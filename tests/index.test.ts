import { describe, it, expect, vi } from 'vitest';
import worker, {
  interactions,
  verifySignature,
  dispatchScheduled,
  consumeQueue,
} from '../src/index';
import type { Env, Command, Job } from '../src/types';
const guildId = '100000000000000001',
  userId = '100000000000000002',
  appId = '100000000000000003',
  interactionId = '100000000000000004';
const hex = (a: ArrayBufferLike) =>
  Array.from(new Uint8Array(a), (b) => b.toString(16).padStart(2, '0')).join(
    '',
  );
async function signed(payload: unknown, overrides: Partial<Env> = {}) {
  const keys = (await crypto.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const publicKey = hex(
    (await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer,
  );
  const body = JSON.stringify(payload),
    timestamp = String(Math.floor(Date.now() / 1000));
  const signature = hex(
    await crypto.subtle.sign(
      'Ed25519',
      keys.privateKey,
      new TextEncoder().encode(timestamp + body),
    ),
  );
  const accept = vi.fn(async (_c: Command) => ({ content: 'accepted' }));
  const env = {
    DISCORD_APPLICATION_ID: appId,
    DISCORD_PUBLIC_KEY: publicKey,
    ALLOWED_GUILD_IDS: guildId,
    ENVIRONMENT: 'test',
    EMERGENCY_STOP: 'false',
    GUILD_MAPS: { idFromName: (n: string) => n, get: () => ({ accept }) },
    ...overrides,
  } as unknown as Env;
  const request = new Request('https://bot.test/interactions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-timestamp': timestamp,
      'x-signature-ed25519': signature,
    },
    body,
  });
  return { request, env, accept, publicKey, timestamp, signature, body };
}
const command = (permissions = '32') => ({
  id: interactionId,
  application_id: appId,
  type: 2,
  guild_id: guildId,
  member: { permissions, user: { id: userId } },
  data: { name: 'map', options: [{ name: 'refresh', type: 1 }] },
});
describe('signed interactions', () => {
  it('accepts a real Ed25519 signature and rejects tampered content', async () => {
    const s = await signed(command());
    expect(
      await verifySignature(
        new TextEncoder().encode(s.body),
        s.timestamp,
        s.signature,
        s.publicKey,
      ),
    ).toBe(true);
    expect(
      await verifySignature(
        new TextEncoder().encode(s.body + ' '),
        s.timestamp,
        s.signature,
        s.publicKey,
      ),
    ).toBe(false);
    expect(
      await verifySignature(
        new TextEncoder().encode(s.body),
        s.timestamp,
        s.signature,
        s.publicKey,
        Date.now() + 600000,
      ),
    ).toBe(false);
  });
  it('answers PING without a guild', async () => {
    const s = await signed({ type: 1, application_id: appId });
    expect(await (await interactions(s.request, s.env)).json()).toEqual({
      type: 1,
    });
  });
  it('persists an authorized command before success', async () => {
    const s = await signed(command());
    const r = await interactions(s.request, s.env);
    expect(((await r.json()) as any).data.content).toBe('accepted');
    expect(s.accept).toHaveBeenCalledWith({
      id: interactionId,
      guildId,
      userId,
      action: 'refresh',
    });
  });
  it('rejects forged application identity', async () => {
    const s = await signed({ ...command(), application_id: userId });
    expect((await interactions(s.request, s.env)).status).toBe(401);
    expect(s.accept).not.toHaveBeenCalled();
  });
  it('denies non-managers', async () => {
    const s = await signed(command('1024'));
    await interactions(s.request, s.env);
    expect(s.accept).not.toHaveBeenCalled();
  });
  it('denies cross-guild resolved targets', async () => {
    const payload = {
      ...command(),
      data: {
        name: 'map',
        options: [
          {
            name: 'setup',
            type: 1,
            options: [{ name: 'channel', type: 7, value: userId }],
          },
        ],
        resolved: {
          channels: { [userId]: { id: userId, type: 0, guild_id: appId } },
        },
      },
    };
    const s = await signed(payload);
    await interactions(s.request, s.env);
    expect(s.accept).not.toHaveBeenCalled();
  });
  it('does not report success after persistence failure', async () => {
    const s = await signed(command());
    s.accept.mockRejectedValueOnce(new Error('database unavailable'));
    const r = await interactions(s.request, s.env);
    expect(((await r.json()) as any).data.content).not.toBe('accepted');
  });
  it('denies a guild outside the allowlist', async () => {
    const s = await signed(command(), { ALLOWED_GUILD_IDS: '' });
    await interactions(s.request, s.env);
    expect(s.accept).not.toHaveBeenCalled();
  });
  it('limits request bytes before signature verification', async () => {
    const s = await signed(command());
    const r = await interactions(
      new Request('https://bot.test/interactions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'x'.repeat(65537),
      }),
      s.env,
    );
    expect(r.status).toBe(413);
  });
  it('keeps operational state out of health output', async () => {
    const r = await worker.fetch(
      new Request('https://bot.test/healthz'),
      {} as Env,
    );
    expect(await r.json()).toEqual({ ok: true });
  });
});
describe('queue and scheduling', () => {
  it('acknowledges only after durable enqueue', async () => {
    const order: string[] = [];
    const message = {
      body: { guildId, id: 'job-1', scheduledAt: 1 },
      ack: () => order.push('ack'),
      retry: vi.fn(),
    };
    const env = {
      ALLOWED_GUILD_IDS: guildId,
      ENVIRONMENT: 'test',
      GUILD_MAPS: {
        idFromName: (n: string) => n,
        get: () => ({
          enqueue: async () => {
            order.push('persist');
          },
        }),
      },
    } as unknown as Env;
    await consumeQueue(
      { messages: [message] } as unknown as MessageBatch<Job>,
      env,
    );
    expect(order).toEqual(['persist', 'ack']);
  });
  it('retries failed delivery without ack', async () => {
    const message = {
      body: { guildId, id: 'job-2', scheduledAt: 1 },
      ack: vi.fn(),
      retry: vi.fn(),
    };
    const env = {
      ALLOWED_GUILD_IDS: guildId,
      ENVIRONMENT: 'test',
      GUILD_MAPS: {
        idFromName: (n: string) => n,
        get: () => ({
          enqueue: async () => {
            throw new Error('failed');
          },
        }),
      },
    } as unknown as Env;
    await consumeQueue(
      { messages: [message] } as unknown as MessageBatch<Job>,
      env,
    );
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalled();
  });
  it('does not advance due time if queue send fails', async () => {
    const run = vi.fn();
    const env = {
      ALLOWED_GUILD_IDS: guildId,
      ENVIRONMENT: 'test',
      REGISTRY_DB: {
        prepare: () => ({
          bind: () => ({
            all: async () => ({
              results: [
                {
                  guild_id: guildId,
                  state: 'active',
                  next_due_at: 1,
                  updated_at: 0,
                },
              ],
            }),
            run,
          }),
        }),
      },
      MAP_UPDATES: {
        send: async () => {
          throw new Error('queue offline');
        },
      },
    } as unknown as Env;
    await dispatchScheduled(env, 1000);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('scheduler isolation', () => {
  it('continues with another guild after one delivery fails', async () => {
    const nextGuild = '100000000000000005';
    const sent: string[] = [];
    const updated: string[] = [];
    const rows = [
      { guild_id: guildId, state: 'active', next_due_at: 1, updated_at: 0 },
      { guild_id: nextGuild, state: 'active', next_due_at: 1, updated_at: 0 },
    ];
    const env = {
      ALLOWED_GUILD_IDS: guildId + ',' + nextGuild,
      ENVIRONMENT: 'test',
      REGISTRY_DB: {
        prepare: () => ({
          bind: (...args: unknown[]) => ({
            all: async () => ({ results: rows }),
            run: async () => {
              updated.push(String(args[2]));
            },
          }),
        }),
      },
      MAP_UPDATES: {
        send: async (job: Job) => {
          sent.push(job.guildId);
          if (job.guildId === guildId) throw new Error('offline');
        },
      },
    } as unknown as Env;
    await dispatchScheduled(env, 1000);
    expect(sent).toEqual([guildId, nextGuild]);
    expect(updated).toEqual([nextGuild]);
  });
});
