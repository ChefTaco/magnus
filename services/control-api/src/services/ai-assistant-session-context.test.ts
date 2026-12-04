import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  conversationFindMany: vi.fn(),
  conversationCreate: vi.fn(),
  providerChat: vi.fn(),
}));

interface StoredConversation { id: string; title: string; createdBy: string; updatedAt: Date; messages: Array<{ role: string; content: string; createdAt: Date }> }
const stored: StoredConversation[] = [
  { id: 'c-alice', title: 'Alice notes', createdBy: 'alice@example.com', updatedAt: new Date('2026-01-02T00:00:00Z'),
    messages: [{ role: 'user', content: 'alice asked about node-1', createdAt: new Date('2026-01-02T00:00:00Z') }] },
  { id: 'c-bob', title: 'Bob notes', createdBy: 'bob@example.com', updatedAt: new Date('2026-01-03T00:00:00Z'),
    messages: [{ role: 'assistant', content: 'bob was shown fixture-private-output', createdAt: new Date('2026-01-03T00:00:00Z') }] },
];

vi.mock('../db/index.js', () => ({
  getDb: () => ({
    aiMemory: { findUnique: async () => null, findMany: async () => [] },
    aiMessage: { findMany: async () => [], create: vi.fn(), count: async () => 2 },
    aiConversation: { update: vi.fn(), create: mocks.conversationCreate, findMany: mocks.conversationFindMany },
    node: { findMany: async () => [] },
    anomalyEvent: { count: async () => 0, findMany: async () => [] },
  }),
}));
vi.mock('./ai-tools.js', () => ({ executeAiTool: vi.fn(), listAvailableTools: () => ['getFleetStatus'] }));
vi.mock('./hivemem-client.js', () => ({ getHiveMemClient: () => ({ configured: false }) }));
vi.mock('./audit-service.js', () => ({ logAuditEvent: vi.fn() }));
vi.mock('./llm-providers/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./llm-providers/index.js')>();
  return { ...actual, getLlmProvider: () => ({ id: 'ollama', name: 'Ollama', isConfigured: () => true, supportsToolCalling: true,
    supportsStructuredOutputs: false, supportsStreaming: false, chat: mocks.providerChat }) };
});

import { chat } from './ai-assistant-service.js';

function systemPromptOfLastCall(): string {
  const request = mocks.providerChat.mock.calls.at(-1)?.[0] as { messages: Array<{ role: string; content: string }> };
  return request.messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n');
}

beforeEach(() => {
  mocks.conversationCreate.mockReset().mockResolvedValue({ id: 'c-new' });
  mocks.conversationFindMany.mockReset().mockImplementation(async ({ where }: { where: { createdBy?: string; id?: { not: string } } }) =>
    stored.filter((conversation) => (where.createdBy === undefined || conversation.createdBy === where.createdBy) && conversation.id !== where.id?.not));
  mocks.providerChat.mockReset().mockResolvedValue({ providerId: 'ollama', providerName: 'Ollama', model: 'test', content: 'ok', thinking: '',
    evalCount: 1, nativeToolCalls: [], usedStructuredOutput: false });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network in tests'); }));
});

describe('prior-session context of a new chat', () => {
  it('holds only the conversations the caller started', async () => {
    await chat({ message: 'hello', type: 'chat', createdBy: 'alice@example.com' });

    expect(mocks.conversationFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ createdBy: 'alice@example.com' }) }));
    const prompt = systemPromptOfLastCall();
    expect(prompt).toContain('alice asked about node-1');
    expect(prompt).not.toContain('fixture-private-output');
    expect(prompt).not.toContain('Bob notes');
  });

  it('is empty for a caller without an identity', async () => {
    await chat({ message: 'hello', type: 'chat', createdBy: 'unknown' });
    await chat({ message: 'hello', type: 'chat' });

    expect(mocks.conversationFindMany).not.toHaveBeenCalled();
    expect(systemPromptOfLastCall()).not.toContain('Recent Conversation History');
  });
});
