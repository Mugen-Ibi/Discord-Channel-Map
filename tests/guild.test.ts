import { env, runInDurableObject } from 'cloudflare:test';
import {
  beforeAll,
  beforeEach,
  afterEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Env, Command } from '../src/types';
import type { GuildMap } from '../src/guild';

const bindings = env as unknown as Env;
const guildId = '100000000000000001';
const targetId = '200000000000000001';
const sourceId = '200000000000000002';
const userId = '300000000000000001';
const botId = bindings.DISCORD_APPLICATION_ID;
const objects: DurableObjectStub<GuildMap>[] = [];
const stub = () => {
  const object = bindings.GUILD_MAPS.get(bindings.GUILD_MAPS.newUniqueId());
  objects.push(object);
  return object;
};
beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('Network disabled'),
  );
});
afterEach(async () => {
  for (const object of objects.splice(0)) {
    await runInDurableObject(object, async (_, ctx) => {
      await ctx.storage.deleteAlarm();
    });
  }
  vi.restoreAllMocks();
});
const command = (
  action: Command['action'],
  extra: Partial<Command> = {},
): Command => ({
  id: crypto.randomUUID(),
  guildId,
  userId,
  action,
  ...extra,
});
type Result = {
  status: number;
  data: unknown;
  uncertain?: boolean;
  retryAt?: number;
};
type Request = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<Result>;
const structure = (method: string, path: string): Result | undefined => {
  if (method !== 'GET') return undefined;
  if (path.endsWith('/channels'))
    return {
      status: 200,
      data: [
        {
          id: targetId,
          guild_id: guildId,
          name: 'guide',
          type: 0,
          position: 0,
          permission_overwrites: [],
        },
        {
          id: sourceId,
          guild_id: guildId,
          name: 'general',
          type: 0,
          position: 1,
          permission_overwrites: [],
        },
      ],
    };
  if (path.endsWith('/roles'))
    return {
      status: 200,
      data: [{ id: guildId, permissions: String(1024 + 2048 + 65536) }],
    };
  if (path.includes('/members/')) return { status: 200, data: { roles: [] } };
  return undefined;
};
beforeAll(async () => {
  await bindings.REGISTRY_DB.prepare(
    'CREATE TABLE IF NOT EXISTS registry (guild_id TEXT PRIMARY KEY,state TEXT,generation INTEGER,next_due_at INTEGER,last_success_at INTEGER,error TEXT,updated_at INTEGER)',
  ).run();
});

describe('Guild durable state', () => {
  it('deduplicates setup across RPC calls and persists the generation', async () => {
    const guild = stub();
    const setup = command('setup', { channelId: targetId });
    expect(await guild.accept(setup)).toEqual(await guild.accept(setup));
    expect(await guild.snapshot()).toMatchObject({
      state: 'active',
      generation: 1,
      pending: 1,
    });
    await runInDurableObject(guild, async (_instance, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it('does not resurrect disabled maps from delayed queue delivery', async () => {
    const guild = stub();
    await guild.accept(command('setup', { channelId: targetId }));
    await guild.accept(command('disable'));
    await guild.enqueue({
      guildId,
      id: 'old-job',
      scheduledAt: Date.now() - 300_000,
    });
    expect(await guild.snapshot()).toMatchObject({
      state: 'disabled',
      pending: 0,
      generation: 2,
    });
  });

  it('binds removal confirmation to the initiating user and generation', async () => {
    const guild = stub();
    await guild.accept(command('setup', { channelId: targetId }));
    const remove = await guild.accept(command('remove'));
    expect(remove.confirmation).toBeTruthy();
    const denied = await guild.accept(
      command('confirm-remove', {
        userId: '300000000000000002',
        confirmation: remove.confirmation,
      }),
    );
    expect(denied.content).toContain('無効');
    await guild.accept(command('setup', { channelId: targetId }));
    const stale = await guild.accept(
      command('confirm-remove', { confirmation: remove.confirmation }),
    );
    expect(stale.content).toContain('無効');
    const fresh = await guild.accept(command('remove'));
    await guild.accept(
      command('confirm-remove', { confirmation: fresh.confirmation }),
    );
    expect(await guild.snapshot()).toMatchObject({
      state: 'removing',
      pending: 1,
    });
  });

  it('halts ambiguous POST recovery without issuing another POST', async () => {
    const guild = stub();
    await guild.accept(command('setup', { channelId: targetId }));
    await runInDurableObject(guild, async (instance, state) => {
      const stored =
        await state.storage.get<Record<string, unknown>>('guild-state');
      await state.storage.put('guild-state', {
        ...stored,
        operations: [
          {
            key: targetId + ':0',
            channelId: targetId,
            index: 0,
            marker: '[channel-map:crashed]',
            startedAt: Date.now(),
          },
        ],
      });
      let posts = 0;
      const request: Request = async (method, path) => {
        if (method === 'POST') posts++;
        return structure(method, path) ?? { status: 200, data: [] };
      };
      Object.defineProperty(instance, 'request', { value: request });
      await state.storage.deleteAlarm();
      await (instance as GuildMap).alarm();
      expect(posts).toBe(0);
      expect(await (instance as GuildMap).snapshot()).toMatchObject({
        state: 'error',
        error: 'uncertain_post_requires_review',
      });
      const saved = await state.storage.get<{ operations: unknown[] }>(
        'guild-state',
      );
      expect(saved?.operations).toHaveLength(1);
    });
  });

  it('recovers a known posted message and edits it instead of posting twice', async () => {
    const guild = stub();
    await guild.accept(command('setup', { channelId: targetId }));
    await runInDurableObject(guild, async (instance, state) => {
      const marker = '[channel-map:known]';
      const stored =
        await state.storage.get<Record<string, unknown>>('guild-state');
      await state.storage.put('guild-state', {
        ...stored,
        operations: [
          {
            key: targetId + ':0',
            channelId: targetId,
            index: 0,
            marker,
            startedAt: Date.now(),
          },
        ],
      });
      let posts = 0;
      let edits = 0;
      const message = {
        id: '400000000000000001',
        channel_id: targetId,
        content: 'old\n' + marker,
        author: { id: botId },
      };
      const request: Request = async (method, path) => {
        if (method === 'POST') posts++;
        if (method === 'PATCH') {
          edits++;
          return { status: 200, data: message };
        }
        if (path.includes('?limit=100'))
          return { status: 200, data: [message] };
        if (path.includes('/messages/')) return { status: 200, data: message };
        return structure(method, path) ?? { status: 500, data: {} };
      };
      Object.defineProperty(instance, 'request', { value: request });
      await state.storage.deleteAlarm();
      await (instance as GuildMap).alarm();
      expect(posts).toBe(0);
      expect(edits).toBe(1);
      expect(await (instance as GuildMap).snapshot()).toMatchObject({
        state: 'active',
        pages: 1,
        pending: 0,
      });
    });
  });

  it('persists a retry schedule when Discord limits the request', async () => {
    const guild = stub();
    await guild.accept(command('setup', { channelId: targetId }));
    await runInDurableObject(guild, async (instance, state) => {
      const retryAt = Date.now() + 60_000;
      Object.defineProperty(instance, 'request', {
        value: async () => ({
          status: 429,
          data: {},
          retryAt,
        }),
      });
      await state.storage.deleteAlarm();
      await (instance as GuildMap).alarm();
      expect(await (instance as GuildMap).snapshot()).toMatchObject({
        state: 'active',
        pending: 1,
        error: 'rate_limited',
      });
      expect(await state.storage.getAlarm()).toBeGreaterThanOrEqual(retryAt);
    });
  });
});

describe('Guild recovery regressions', () => {
  it('rejects an exclusion outside the live guild without publishing', async () => {
    const guild = stub();
    await guild.accept(command('setup', { channelId: targetId }));
    await guild.accept(
      command('exclude-add', { channelId: '299999999999999999' }),
    );
    await runInDurableObject(guild, async (instance, state) => {
      let writes = 0;
      Object.defineProperty(instance, 'request', {
        value: async (method: string, path: string) => {
          if (method !== 'GET') writes++;
          return structure(method, path) ?? { status: 500, data: {} };
        },
      });
      await state.storage.deleteAlarm();
      await (instance as GuildMap).alarm();
      expect(writes).toBe(0);
      expect(await (instance as GuildMap).snapshot()).toMatchObject({
        state: 'error',
        error: 'invalid_exclusion_channel',
      });
    });
  });

  it('keeps the dispatcher due time when projecting a successful update', async () => {
    const guild = stub();
    await guild.accept(command('setup', { channelId: targetId }));
    const due = Date.now() + 100_000;
    await bindings.REGISTRY_DB.prepare(
      'INSERT OR REPLACE INTO registry (guild_id,state,generation,next_due_at,updated_at) VALUES (?,?,?,?,?)',
    )
      .bind(guildId, 'active', 1, due, Date.now())
      .run();
    await runInDurableObject(guild, async (instance, state) => {
      Object.defineProperty(instance, 'request', {
        value: async (method: string, path: string) => {
          return (
            structure(method, path) ?? {
              status: 200,
              data: { id: '400000000000000002' },
            }
          );
        },
      });
      await state.storage.deleteAlarm();
      await (instance as GuildMap).alarm();
    });
    const row = await bindings.REGISTRY_DB.prepare(
      'SELECT next_due_at FROM registry WHERE guild_id=?',
    )
      .bind(guildId)
      .first<{ next_due_at: number }>();
    expect(row?.next_due_at).toBe(due);
  });

  it('purges a completed removal tombstone only after the retention period', async () => {
    const guild = stub();
    await guild.accept(command('setup', { channelId: targetId }));
    await runInDurableObject(guild, async (instance, state) => {
      const stored =
        await state.storage.get<Record<string, unknown>>('guild-state');
      await state.storage.put('guild-state', {
        ...stored,
        state: 'removed',
        removedAt: Date.now() - 8 * 86_400_000,
        requests: [],
        outbox: false,
      });
      await state.storage.deleteAlarm();
      await (instance as GuildMap).alarm();
      expect(await (instance as GuildMap).snapshot()).toMatchObject({
        state: 'pending',
        generation: 0,
        pages: 0,
      });
      const saved = await state.storage.get<{
        config?: unknown;
        receipts: Record<string, unknown>;
      }>('guild-state');
      expect(saved?.config).toBeUndefined();
      expect(saved?.receipts).toEqual({});
    });
  });

  it('stops already persisted work if its guild is no longer allowed', async () => {
    const guild = stub();
    const other = '100000000000000099';
    await guild.accept(
      command('setup', { guildId: other, channelId: targetId }),
    );
    await runInDurableObject(guild, async (instance, state) => {
      let calls = 0;
      Object.defineProperty(instance, 'request', {
        value: async () => {
          calls++;
          return { status: 500, data: {} };
        },
      });
      await state.storage.deleteAlarm();
      await (instance as GuildMap).alarm();
      expect(calls).toBe(0);
      expect(await (instance as GuildMap).snapshot()).toMatchObject({
        state: 'error',
        error: 'guild_not_allowed',
      });
    });
  });
});
