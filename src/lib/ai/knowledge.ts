import type { SupabaseClient } from '@supabase/supabase-js';
import type { AiConfig } from './types';
import { chunkText } from './chunk';
import { embedTexts, toVectorLiteral } from './embeddings';

// ============================================================
// Knowledge base: ingest (chunk + optionally embed) and hybrid
// retrieve (semantic when an embeddings key is present, topped up with
// lexical full-text search).
// ============================================================

interface MatchRow {
  id: string;
  content: string;
}

/**
 * (Re)build the chunks for one document. Deletes the document's
 * existing chunks, re-chunks the content, and — when the account has an
 * embeddings key — embeds each chunk. Runs under whatever client the
 * caller passes (service-role for ingest routes).
 *
 * Throws on embedding failure so the ingest route can report it; the
 * chunks are only written once embedding (if attempted) succeeds, so a
 * failed embed never leaves half-indexed rows.
 */
export async function ingestDocument(
  db: SupabaseClient,
  accountId: string,
  config: Pick<AiConfig, 'embeddingsApiKey'>,
  documentId: string,
  content: string
): Promise<void> {
  const chunks = chunkText(content);

  // Replace, don't append — re-ingest must be idempotent.
  const { error: delErr } = await db
    .from('ai_knowledge_chunks')
    .delete()
    .eq('document_id', documentId);
  if (delErr) throw delErr;

  if (chunks.length === 0) return;

  // Embed if a key is set, but DON'T let an embedding failure stop the
  // chunks from being stored: a failed embed must still leave the
  // document searchable lexically. We record the error and rethrow it
  // AFTER inserting (embedding-less) rows, so the route can warn
  // "semantic indexing failed" — which is now truthful, because lexical
  // search really does still work.
  let embeddings: number[][] | null = null;
  let embedError: unknown = null;
  if (config.embeddingsApiKey) {
    try {
      embeddings = await embedTexts(config.embeddingsApiKey, chunks);
    } catch (err) {
      embedError = err;
    }
  }

  const rows = chunks.map((content, i) => ({
    document_id: documentId,
    account_id: accountId,
    chunk_index: i,
    content,
    embedding: embeddings ? toVectorLiteral(embeddings[i]) : null,
  }));

  const { error: insErr } = await db.from('ai_knowledge_chunks').insert(rows);
  if (insErr) throw insErr;

  if (embedError) throw embedError;
}

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'any',
  'are',
  'be',
  'can',
  'could',
  'do',
  'does',
  'for',
  'from',
  'get',
  'got',
  'have',
  'has',
  'he',
  'her',
  'here',
  'hi',
  'hello',
  'how',
  'i',
  'if',
  'in',
  'is',
  'it',
  'its',
  'me',
  'much',
  'my',
  'of',
  'on',
  'or',
  'our',
  'please',
  'she',
  'so',
  'some',
  'tell',
  'that',
  'the',
  'their',
  'them',
  'there',
  'they',
  'this',
  'to',
  'us',
  'want',
  'was',
  'we',
  'what',
  'when',
  'where',
  'which',
  'who',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

/**
 * Meaningful words from a customer message, for the keyword fallback.
 * Letters and digits only, lower-case, no filler words.
 */
export function significantTerms(query: string, max = 6): string[] {
  const seen = new Set<string>();
  for (const raw of query.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 3 || STOP_WORDS.has(raw) || seen.has(raw)) continue;
    seen.add(raw);
    if (seen.size >= max) break;
  }
  return [...seen];
}

/**
 * Retrieve up to `k` knowledge excerpts relevant to `queryText`.
 *
 * Semantic-primary when an embeddings key is configured (embed the
 * query → cosine-nearest chunks), then topped up with lexical full-text
 * matches to fill `k`. Lexical-only when there's no key. Best-effort:
 * any failure (no KB, embedding error, RPC error) degrades to fewer or
 * zero results and never throws into the draft / auto-reply path.
 */
export async function retrieveKnowledge(
  db: SupabaseClient,
  accountId: string,
  config: Pick<AiConfig, 'embeddingsApiKey'>,
  queryText: string,
  k = 5
): Promise<string[]> {
  const query = queryText.trim();
  if (!query || k <= 0) return [];

  // Skip everything when the account has no knowledge base — otherwise
  // every draft / auto-reply would pay for a query embedding + two RPCs
  // just to get []. One cheap indexed COUNT (head, no rows) instead of a
  // paid embeddings call on the hot path.
  try {
    const { count, error } = await db
      .from('ai_knowledge_chunks')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId);
    if (error || !count) return [];
  } catch {
    return [];
  }

  const picked = new Map<string, string>(); // id → content, preserves order

  // Semantic path.
  if (config.embeddingsApiKey) {
    try {
      const [queryEmbedding] = await embedTexts(config.embeddingsApiKey, [
        query,
      ]);
      if (queryEmbedding) {
        const { data, error } = await db.rpc('match_ai_knowledge_semantic', {
          p_account_id: accountId,
          p_query_embedding: toVectorLiteral(queryEmbedding),
          p_match_count: k,
        });
        if (!error && Array.isArray(data)) {
          for (const row of data as MatchRow[]) picked.set(row.id, row.content);
        }
      }
    } catch (err) {
      console.error(
        '[ai knowledge] semantic retrieval failed, falling back to FTS:',
        err
      );
    }
  }

  // Lexical top-up (also the sole path when there's no embeddings key).
  if (picked.size < k) {
    try {
      const { data, error } = await db.rpc('match_ai_knowledge_fts', {
        p_account_id: accountId,
        p_query: query,
        p_match_count: k,
      });
      if (!error && Array.isArray(data)) {
        for (const row of data as MatchRow[]) {
          if (picked.size >= k) break;
          if (!picked.has(row.id)) picked.set(row.id, row.content);
        }
      }
    } catch (err) {
      console.error('[ai knowledge] lexical retrieval failed:', err);
    }
  }

  // The full-text query above needs EVERY word to appear in a chunk, so a
  // natural question ("how much is the burger?") often matches nothing.
  // Fall back to the meaningful words one by one and rank chunks by how
  // many of them they contain.
  if (picked.size < k) {
    const terms = significantTerms(query);
    if (terms.length > 0) {
      try {
        const results = await Promise.all(
          terms.map((term) =>
            db.rpc('match_ai_knowledge_fts', {
              p_account_id: accountId,
              p_query: term,
              p_match_count: k * 2,
            })
          )
        );
        const score = new Map<string, { content: string; hits: number }>();
        for (const { data, error } of results) {
          if (error || !Array.isArray(data)) continue;
          for (const row of data as MatchRow[]) {
            const cur = score.get(row.id);
            if (cur) cur.hits += 1;
            else score.set(row.id, { content: row.content, hits: 1 });
          }
        }
        const ranked = [...score.entries()].sort(
          (a, b) => b[1].hits - a[1].hits
        );
        for (const [id, v] of ranked) {
          if (picked.size >= k) break;
          if (!picked.has(id)) picked.set(id, v.content);
        }
      } catch (err) {
        console.error('[ai knowledge] keyword fallback failed:', err);
      }
    }
  }

  return Array.from(picked.values()).slice(0, k);
}

/**
 * A small knowledge base (a menu, opening hours...) fits in the prompt, so
 * give the model all of it instead of guessing which excerpts match the
 * question. Returns null when it is empty or too big; the caller then
 * falls back to `retrieveKnowledge`.
 */
export async function loadWholeKnowledge(
  db: SupabaseClient,
  accountId: string,
  maxChars = 30000
): Promise<string[] | null> {
  try {
    const { data, error } = await db
      .from('ai_knowledge_chunks')
      .select('content')
      .eq('account_id', accountId)
      .order('document_id', { ascending: true })
      .order('chunk_index', { ascending: true })
      .limit(200);
    if (error || !Array.isArray(data) || data.length === 0) return null;
    const chunks = (data as { content: string }[]).map((r) => r.content);
    const total = chunks.reduce((n, c) => n + c.length, 0);
    return total <= maxChars ? chunks : null;
  } catch {
    return null;
  }
}
