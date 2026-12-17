import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AiConfig } from './types';

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  startOrder: vi.fn(),
  placeAiOrder: vi.fn(),
  loadWholeKnowledge: vi.fn(),
  state: {
    outletCount: 0,
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as Record<string, unknown>[],
    claim: true as boolean,
    updatePayload: null as Record<string, unknown> | null,
    rpcCalls: [] as { name: string; args: unknown }[],
  },
}));

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }));
vi.mock('./context', () => ({
  buildConversationContext: h.buildConversationContext,
}));
vi.mock('./knowledge', () => ({
  retrieveKnowledge: h.retrieveKnowledge,
  loadWholeKnowledge: h.loadWholeKnowledge,
}));
vi.mock('./generate', () => ({ generateReply: h.generateReply }));
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.engineSendText }));
vi.mock('@/lib/orders/runtime', () => ({
  startOrderForConversation: h.startOrder,
  placeAiOrder: h.placeAiOrder,
}));
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        // .select().eq().eq().in() → active auto-responders
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        };
        return chain;
      }
      if (table === 'pos_outlets') {
        // .select(head count).eq().eq() → enabled shops
        const chain = {
          select: () => chain,
          eq: () => chain,
          then: (resolve: (v: unknown) => unknown) =>
            resolve({ count: h.state.outletCount, error: null }),
        };
        return chain;
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayload = payload;
          return { eq: () => Promise.resolve({ error: null }) };
        },
      };
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args });
      return Promise.resolve({ data: h.state.claim, error: null });
    },
  }),
}));

import { dispatchInboundToAiReply } from './auto-reply';

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
};

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  };
}

beforeEach(() => {
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  };
  h.state.autoResponders = [];
  h.state.outletCount = 0;
  h.state.claim = true;
  h.state.updatePayload = null;
  h.state.rpcCalls = [];
  h.loadAiConfig.mockResolvedValue(aiConfig());
  h.buildConversationContext.mockResolvedValue([
    { role: 'user', content: 'hi' },
  ]);
  h.retrieveKnowledge.mockResolvedValue([]);
  h.loadWholeKnowledge.mockResolvedValue(null);
  h.placeAiOrder.mockReset();
  h.placeAiOrder.mockResolvedValue({ ok: true });
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false });
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' });
  h.startOrder.mockReset();
  h.startOrder.mockResolvedValue('started');
});

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3 },
      },
    ]);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' })
    );
  });

  it('sends the reply, then starts the order flow when the AI asks for it', async () => {
    h.generateReply.mockResolvedValue({
      text: 'Sure, let me get you the menu.',
      handoff: false,
      startOrder: true,
    });
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Sure, let me get you the menu.' })
    );
    expect(h.startOrder).toHaveBeenCalledWith({
      accountId: 'acct-1',
      userId: 'user-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
    });
  });

  it('places an order the AI collected, without sending the AI line', async () => {
    h.state.outletCount = 1;
    const order = { order_type: 'collection', items: [] };
    h.generateReply.mockResolvedValue({
      text: 'Lovely, sending your payment link!',
      handoff: false,
      order,
    });
    await dispatchInboundToAiReply(ARGS);
    expect(h.placeAiOrder).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1' }),
      order
    );
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.startOrder).not.toHaveBeenCalled();
    // The prompt teaches order-taking because a shop is connected.
    expect(h.generateReply.mock.calls[0][0].systemPrompt).toContain(
      '[[ORDER]]'
    );
  });

  it('tells the customer what to fix when the order has a problem', async () => {
    h.placeAiOrder.mockResolvedValue({
      ok: false,
      message: 'Chicken Burger needs a side.',
    });
    h.generateReply.mockResolvedValue({
      text: 'On it!',
      handoff: false,
      order: {},
    });
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Chicken Burger needs a side.' })
    );
  });

  it('gives the AI the whole knowledge base when it is small', async () => {
    h.loadWholeKnowledge.mockResolvedValue(['Full menu here']);
    await dispatchInboundToAiReply(ARGS);
    expect(h.retrieveKnowledge).not.toHaveBeenCalled();
    expect(h.generateReply.mock.calls[0][0].systemPrompt).toContain(
      'Full menu here'
    );
  });

  it('does not start an order on an ordinary reply', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(h.startOrder).not.toHaveBeenCalled();
  });

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.']);
    await dispatchInboundToAiReply(ARGS);
    expect(h.retrieveKnowledge).toHaveBeenCalled();
    const systemPrompt = h.generateReply.mock.calls[0][0]
      .systemPrompt as string;
    expect(systemPrompt).toContain('Returns accepted within 30 days.');
  });

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [
      { id: 'auto-1', trigger_type: 'new_message_received' },
    ];
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  const orderKeyword = {
    id: 'auto-2',
    trigger_type: 'keyword_match',
    trigger_config: {
      keywords: ['order', 'menu'],
      match_type: 'word',
      case_sensitive: false,
    },
  };

  it('stands down when a keyword automation matches the message', async () => {
    h.state.autoResponders = [orderKeyword];
    await dispatchInboundToAiReply({ ...ARGS, messageText: 'I want to order' });
    expect(h.generateReply).not.toHaveBeenCalled();
  });

  it('still replies when a keyword automation does not match', async () => {
    h.state.autoResponders = [orderKeyword];
    await dispatchInboundToAiReply({ ...ARGS, messageText: 'hello' });
    expect(h.generateReply).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });

  it('does not send when the atomic slot claim loses the race', async () => {
    h.state.claim = false;
    await dispatchInboundToAiReply(ARGS);
    // It still attempts the claim, but the send is skipped.
    expect(h.state.rpcCalls).toHaveLength(1);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null);
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }));
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when the per-conversation cap is reached', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([]);
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });
});

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply, writes a summary, and does not send on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.state.rpcCalls).toHaveLength(0);
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
    });
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off'
    );
    // No handoff target configured → conversation left unassigned.
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id');
  });

  it('routes to the configured handoff agent on handoff', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }));
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-7',
    });
  });
});
