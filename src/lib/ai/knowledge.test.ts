import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({ embedTexts: vi.fn() }));
vi.mock('./embeddings', () => ({
  embedTexts: h.embedTexts,
  toVectorLiteral: (v: number[]) => `[${v.join(',')}]`,
}));

import {
  retrieveKnowledge,
  ingestDocument,
  significantTerms,
} from './knowledge';

interface FakeState {
  semantic: { id: string; content: string }[];
  fts: { id: string; content: string }[];
  chunkCount: number;
  rpcCalls: string[];
  inserted: Record<string, unknown>[] | null;
  deletedFor: string | null;
}

function makeDb() {
  const state: FakeState = {
    semantic: [],
    fts: [],
    chunkCount: 5, // account has a non-empty KB by default
    rpcCalls: [],
    inserted: null,
    deletedFor: null,
  };
  const db = {
    rpc: (name: string) => {
      state.rpcCalls.push(name);
      if (name === 'match_ai_knowledge_semantic')
        return Promise.resolve({ data: state.semantic, error: null });
      if (name === 'match_ai_knowledge_fts')
        return Promise.resolve({ data: state.fts, error: null });
      return Promise.resolve({ data: null, error: null });
    },
    from: () => ({
      // retrieveKnowledge's empty-KB count guard.
      select: () => ({
        eq: () => Promise.resolve({ count: state.chunkCount, error: null }),
      }),
      delete: () => ({
        eq: (_col: string, val: string) => {
          state.deletedFor = val;
          return Promise.resolve({ error: null });
        },
      }),
      insert: (rows: Record<string, unknown>[]) => {
        state.inserted = rows;
        return Promise.resolve({ error: null });
      },
    }),
  };
  return { db: db as unknown as SupabaseClient, state };
}

beforeEach(() => {
  h.embedTexts.mockReset();
  h.embedTexts.mockImplementation(async (_key: string, inputs: string[]) =>
    inputs.map((_, i) => [i, i])
  );
});

describe('retrieveKnowledge', () => {
  it('returns [] for an empty query without touching the DB', async () => {
    const { db, state } = makeDb();
    expect(
      await retrieveKnowledge(db, 'acct', { embeddingsApiKey: null }, '  ')
    ).toEqual([]);
    expect(state.rpcCalls).toEqual([]);
  });

  it('short-circuits (no embed, no RPC) when the KB is empty', async () => {
    const { db, state } = makeDb();
    state.chunkCount = 0;
    const out = await retrieveKnowledge(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'q'
    );
    expect(out).toEqual([]);
    expect(h.embedTexts).not.toHaveBeenCalled();
    expect(state.rpcCalls).toEqual([]);
  });

  it('uses lexical FTS only when there is no embeddings key', async () => {
    const { db, state } = makeDb();
    state.fts = [{ id: 'f1', content: 'F1' }];
    const out = await retrieveKnowledge(
      db,
      'acct',
      { embeddingsApiKey: null },
      'q'
    );
    expect(out).toEqual(['F1']);
    expect(state.rpcCalls).toEqual(['match_ai_knowledge_fts']);
    expect(h.embedTexts).not.toHaveBeenCalled();
  });

  it('uses semantic search when an embeddings key is present', async () => {
    const { db, state } = makeDb();
    state.semantic = [
      { id: 's1', content: 'S1' },
      { id: 's2', content: 'S2' },
      { id: 's3', content: 'S3' },
    ];
    const out = await retrieveKnowledge(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'q',
      3
    );
    expect(out).toEqual(['S1', 'S2', 'S3']);
    expect(h.embedTexts).toHaveBeenCalledTimes(1);
    // Enough semantic hits → no FTS top-up.
    expect(state.rpcCalls).toEqual(['match_ai_knowledge_semantic']);
  });

  it('tops up with FTS and dedupes when semantic is short', async () => {
    const { db, state } = makeDb();
    state.semantic = [
      { id: 's1', content: 'S1' },
      { id: 's2', content: 'S2' },
    ];
    state.fts = [
      { id: 's2', content: 'S2-dup' }, // dedup by id
      { id: 'f1', content: 'F1' },
    ];
    const out = await retrieveKnowledge(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'q',
      3
    );
    expect(out).toEqual(['S1', 'S2', 'F1']);
    expect(state.rpcCalls).toEqual([
      'match_ai_knowledge_semantic',
      'match_ai_knowledge_fts',
    ]);
  });
});

describe('ingestDocument', () => {
  it('embeds chunks when a key is present', async () => {
    const { db, state } = makeDb();
    await ingestDocument(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'doc-1',
      'hello world'
    );
    expect(h.embedTexts).toHaveBeenCalledTimes(1);
    expect(state.deletedFor).toBe('doc-1');
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted![0].embedding).toBe('[0,0]'); // literal from mocked embed
    expect(state.inserted![0].account_id).toBe('acct');
  });

  it('stores chunks without embeddings when there is no key', async () => {
    const { db, state } = makeDb();
    await ingestDocument(
      db,
      'acct',
      { embeddingsApiKey: null },
      'doc-1',
      'hello world'
    );
    expect(h.embedTexts).not.toHaveBeenCalled();
    expect(state.inserted![0].embedding).toBeNull();
  });

  it('deletes existing chunks and inserts nothing for empty content', async () => {
    const { db, state } = makeDb();
    await ingestDocument(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'doc-1',
      '   '
    );
    expect(state.deletedFor).toBe('doc-1');
    expect(state.inserted).toBeNull();
    expect(h.embedTexts).not.toHaveBeenCalled();
  });

  it('still stores lexical chunks when embedding fails, then rethrows', async () => {
    const { db, state } = makeDb();
    h.embedTexts.mockRejectedValueOnce(new Error('rate limited'));
    await expect(
      ingestDocument(
        db,
        'acct',
        { embeddingsApiKey: 'sk-x' },
        'doc-1',
        'hello world'
      )
    ).rejects.toThrow('rate limited');
    // Chunks were inserted (lexical search works) despite the embed failure…
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted![0].embedding).toBeNull();
  });
});

describe('significantTerms', () => {
  it('drops filler words and keeps the meaningful ones', () => {
    expect(significantTerms('How much is Medhu Vada?')).toEqual([
      'medhu',
      'vada',
    ]);
  });

  it('dedupes, lower-cases and caps the count', () => {
    expect(significantTerms('Burger BURGER fries')).toEqual([
      'burger',
      'fries',
    ]);
    expect(
      significantTerms('alpha bravo charlie delta echo foxtrot golf hotel', 3)
    ).toHaveLength(3);
  });

  it('returns nothing for a pure greeting', () => {
    expect(significantTerms('hi there!')).toEqual([]);
  });
});

describe('retrieveKnowledge keyword fallback', () => {
  it('falls back to per-word search when the all-words query is empty', async () => {
    const { db, state } = makeDb();
    state.fts = [];
    const calls: string[] = [];
    const rpc = db as unknown as {
      rpc: (n: string, a: { p_query: string }) => Promise<unknown>;
    };
    const original = rpc.rpc;
    rpc.rpc = (name: string, args: { p_query: string }) => {
      calls.push(args.p_query);
      if (args.p_query === 'medhu' || args.p_query === 'vada')
        return Promise.resolve({
          data: [{ id: 'm1', content: 'MEDHU VADA' }],
          error: null,
        });
      return original(name, args);
    };
    const out = await retrieveKnowledge(
      db,
      'acct',
      { embeddingsApiKey: null },
      'How much is Medhu Vada?'
    );
    expect(out).toEqual(['MEDHU VADA']);
    expect(calls).toContain('medhu');
    expect(calls).toContain('vada');
  });
});

describe('loadWholeKnowledge', () => {
  function dbWith(rows: { content: string }[] | null, error = false) {
    const q: Record<string, unknown> = {};
    q.select = () => q;
    q.eq = () => q;
    q.order = () => q;
    q.limit = () =>
      Promise.resolve({ data: rows, error: error ? { message: 'x' } : null });
    return { from: () => q } as unknown as SupabaseClient;
  }

  it('returns every chunk when the knowledge base is small', async () => {
    const { loadWholeKnowledge } = await import('./knowledge');
    const out = await loadWholeKnowledge(
      dbWith([{ content: 'a' }, { content: 'b' }]),
      'acct'
    );
    expect(out).toEqual(['a', 'b']);
  });

  it('returns null when empty, too big or failing', async () => {
    const { loadWholeKnowledge } = await import('./knowledge');
    expect(await loadWholeKnowledge(dbWith([]), 'acct')).toBeNull();
    expect(
      await loadWholeKnowledge(
        dbWith([{ content: 'x'.repeat(50) }]),
        'acct',
        10
      )
    ).toBeNull();
    expect(await loadWholeKnowledge(dbWith(null, true), 'acct')).toBeNull();
  });
});
