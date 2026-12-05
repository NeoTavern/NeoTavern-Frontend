import { beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory localforage: one Map per store name, shared across instances like IndexedDB.
const stores = new Map<string, Map<string, unknown>>();
vi.mock('localforage', () => ({
  default: {
    createInstance: ({ storeName }: { storeName: string }) => {
      if (!stores.has(storeName)) stores.set(storeName, new Map());
      const data = stores.get(storeName)!;
      return {
        getItem: async (key: string) => structuredClone(data.get(key) ?? null),
        setItem: async (key: string, value: unknown) => {
          data.set(key, structuredClone(value));
          return value;
        },
        removeItem: async (key: string) => {
          data.delete(key);
        },
        clear: async () => data.clear(),
        iterate: async (fn: (value: unknown, key: string) => unknown) => {
          for (const [key, value] of data) fn(structuredClone(value), key);
        },
      };
    },
  },
}));

import { UsageStorage } from '../src/extensions/built-in/usage-tracker/storage';

function capture(generationId: string, messageIndex: number, chatFile = 'chat-a', payloadSize = 100) {
  return {
    generationId,
    messageIndex,
    chatFile,
    source: 'test',
    model: 'model',
    request: { body: 'x'.repeat(payloadSize) },
  };
}

describe('UsageStorage captures', () => {
  beforeEach(() => {
    stores.clear();
    vi.useFakeTimers();
  });

  it('finds captures per message and chat, and updates them by generation id', async () => {
    const storage = new UsageStorage();
    vi.setSystemTime(1000);
    await storage.addCapture(capture('g1', 3), 1e9);
    vi.setSystemTime(2000);
    await storage.addCapture(capture('g2', 3), 1e9);
    await storage.addCapture(capture('g3', 3, 'chat-b'), 1e9);

    expect(await storage.hasCapturesForMessage('chat-a', 3)).toBe(true);
    expect(await storage.hasCapturesForMessage('chat-a', 4)).toBe(false);
    expect((await storage.getCapturesForMessage('chat-a', 3)).map((c) => c.generationId)).toEqual(['g2', 'g1']);

    const updated = await storage.updateCapture('g1', { status: 'complete', responseText: 'done' }, 1e9);
    expect(updated?.status).toBe('complete');
    // A new instance reads the store itself, so this checks what was persisted.
    const reread = await new UsageStorage().getCapturesForChat('chat-a');
    expect(reread.find((c) => c.generationId === 'g1')?.responseText).toBe('done');
  });

  it('evicts the oldest captures past the size limit, counting updated sizes', async () => {
    const storage = new UsageStorage();
    vi.setSystemTime(1000);
    const first = await storage.addCapture(capture('g1', 1, 'chat-a', 1000), 1e9);
    vi.setSystemTime(2000);
    await storage.addCapture(capture('g2', 2, 'chat-a', 1000), 1e9);

    // Growing g2 past the limit for both evicts the oldest one only.
    const limit = first.sizeBytes * 2 + 500;
    await storage.updateCapture('g2', { responseText: 'y'.repeat(1000) }, limit);

    const remaining = await new UsageStorage().getCaptures();
    expect(remaining.items.map((c) => c.generationId)).toEqual(['g2']);
    expect(await storage.hasCapturesForMessage('chat-a', 1)).toBe(false);
  });

  it('drops captures of deleted messages and later ones in that chat only', async () => {
    const storage = new UsageStorage();
    await storage.addCapture(capture('g1', 1), 1e9);
    await storage.addCapture(capture('g2', 2), 1e9);
    await storage.addCapture(capture('g3', 5), 1e9);
    await storage.addCapture(capture('g4', 5, 'chat-b'), 1e9);

    await storage.handleDeletedMessages('chat-a', [2]);

    expect(await storage.hasCapturesForMessage('chat-a', 1)).toBe(true);
    expect(await storage.hasCapturesForMessage('chat-a', 2)).toBe(false);
    expect(await storage.hasCapturesForMessage('chat-a', 5)).toBe(false);
    expect(await storage.hasCapturesForMessage('chat-b', 5)).toBe(true);
    expect((await new UsageStorage().getCaptures()).total).toBe(2);
  });
});
