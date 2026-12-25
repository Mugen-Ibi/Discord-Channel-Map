import { describe, it, expect } from 'vitest';
import { env as runtimeEnv } from 'cloudflare:test';
import {
  createBackup,
  readBackup,
  listBackups,
  validateGuildBackup,
  type GuildBackup,
} from '../src/backup';
import type { Env } from '../src/types';
const guild = '100000000000000001';
function fixture(): GuildBackup {
  return {
    schemaVersion: 1,
    config: {
      guildId: guild,
      channelId: '100000000000000002',
      excluded: [],
      generation: 1,
      enabled: true,
    },
    pages: [],
    operations: [],
    lastSuccessAt: null,
    state: 'active',
  };
}
function setup() {
  const items = new Map<string, string>();
  let snapshot: GuildBackup | null = fixture();
  const bucket = {
    head: async (k: string) => (items.has(k) ? {} : null),
    get: async (k: string) =>
      items.has(k)
        ? {
            size: items.get(k)!.length,
            json: async () => JSON.parse(items.get(k)!),
          }
        : null,
    put: async (k: string, v: string, options?: { onlyIf?: unknown }) => {
      if (options?.onlyIf && items.has(k)) return null;
      items.set(k, v);
      return {};
    },
    delete: async (k: string) => {
      items.delete(k);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      truncated: false,
      objects: [...items.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((key) => ({ key })),
    }),
  };
  const env = {
    ENVIRONMENT: 'test',
    DISCORD_APPLICATION_ID: '100000000000000003',
    ALLOWED_GUILD_IDS: guild,
    BACKUP_KEY: btoa('x'.repeat(32)),
    BACKUPS: bucket,
    GUILD_MAPS: {
      idFromName: (s: string) => s,
      get: () => ({ exportBackup: async () => snapshot }),
    },
    REGISTRY_DB: {
      prepare: () => ({ bind: () => ({ first: async () => null }) }),
    },
  } as unknown as Env & { BACKUPS: R2Bucket; BACKUP_KEY: string };
  return {
    env,
    items,
    setSnapshot: (v: GuildBackup | null) => {
      snapshot = v;
    },
  };
}
describe('encrypted backups', () => {
  it('round trips DO authority without a registry row and encrypts contents', async () => {
    const { env, items } = setup();
    const name = await createBackup(env, Date.UTC(2026, 9, 22));
    expect((await readBackup(env, name)).guilds).toEqual([fixture()]);
    expect(items.get(name)).not.toContain(guild);
    expect(await createBackup(env, Date.UTC(2026, 9, 22) + 1)).toBe(name);
    expect(items.size).toBe(1);
  });
  it('rejects wrong keys, tampering and cross-environment paths', async () => {
    const { env, items } = setup();
    const name = await createBackup(env, Date.UTC(2026, 9, 22));
    await expect(
      readBackup({ ...env, BACKUP_KEY: btoa('z'.repeat(32)) }, name),
    ).rejects.toThrow();
    await expect(
      readBackup({ ...env, ENVIRONMENT: 'production' }, name),
    ).rejects.toThrow();
    const envelope = JSON.parse(items.get(name)!);
    envelope.ciphertext = btoa('corrupt');
    items.set(name, JSON.stringify(envelope));
    await expect(readBackup(env, name)).rejects.toThrow();
  });
  it('rotates only matching successful daily objects and keeps manual separately', async () => {
    const { env, items } = setup();
    items.set('unrelated', 'keep');
    for (let i = 0; i < 9; i++)
      await createBackup(env, Date.UTC(2026, 9, 1 + i));
    const manual = await createBackup(env, Date.UTC(2026, 9, 10), true);
    expect((await listBackups(env)).length).toBe(8);
    expect(items.has(manual)).toBe(true);
    expect(items.get('unrelated')).toBe('keep');
  });
  it('rejects malformed or extra credential fields and preserves unresolved operations', () => {
    expect(() =>
      validateGuildBackup({ ...fixture(), token: 'secret' }),
    ).toThrow();
    expect(() =>
      validateGuildBackup({ ...fixture(), state: 'removed' }),
    ).toThrow();
    const value = fixture();
    value.operations = [
      {
        key: '100000000000000002:0',
        channelId: '100000000000000002',
        index: 0,
        marker: '[channel-map:12345678-1234-4234-8234-123456789abc]',
        startedAt: 1,
      },
    ];
    expect(validateGuildBackup(value).operations).toEqual(value.operations);
  });
  it('does not rotate on incomplete capture', async () => {
    const { env, items, setSnapshot } = setup();
    await createBackup(env, Date.UTC(2026, 9, 1));
    setSnapshot({ ...fixture(), schemaVersion: 2 } as unknown as GuildBackup);
    await expect(createBackup(env, Date.UTC(2026, 9, 2))).rejects.toThrow();
    expect(items.size).toBe(1);
  });
  it('preserves good generations on a failed read-back and resumes cleanup on the next hourly check', async () => {
    const { env, items } = setup();
    for (let day = 1; day <= 7; day++)
      await createBackup(env, Date.UTC(2026, 9, day));
    const store = env.BACKUPS!;
    const get = store.get;
    store.get = async () => {
      throw new Error('temporary read failure');
    };
    const now = Date.UTC(2026, 9, 8);
    await expect(createBackup(env, now)).rejects.toThrow(
      'temporary read failure',
    );
    expect(items.size).toBe(8);
    store.get = get;
    await createBackup(env, now + 3600000);
    expect(items.size).toBe(7);
    expect([...items.keys()].some((k) => k.endsWith('2026-10-01.json'))).toBe(
      false,
    );
  });
});

it('rejects empty scope and missing live state before rotation', async () => {
  const { env, setSnapshot, items } = setup();
  await expect(
    createBackup({ ...env, ALLOWED_GUILD_IDS: '' }, Date.now()),
  ).rejects.toThrow();
  setSnapshot(null);
  env.REGISTRY_DB = {
    prepare: () => ({
      bind: () => ({ first: async () => ({ state: 'active' }) }),
    }),
  } as unknown as D1Database;
  await expect(createBackup(env, Date.now())).rejects.toThrow();
  expect(items.size).toBe(0);
});
it('rejects duplicate page slots across pending operations and saved pages', () => {
  const value = fixture();
  const marker = '[channel-map:12345678-1234-4234-8234-123456789abc]';
  value.pages = [
    {
      channelId: value.config.channelId,
      index: 0,
      messageId: '100000000000000004',
      hash: '',
      marker,
    },
  ];
  value.operations = [
    {
      channelId: value.config.channelId,
      index: 0,
      key: value.config.channelId + ':0',
      marker: '[channel-map:22345678-1234-4234-8234-123456789abc]',
      startedAt: 1,
    },
  ];
  expect(() => validateGuildBackup(value)).toThrow();
  expect(() =>
    validateGuildBackup({ ...fixture(), state: ['active'] }),
  ).toThrow();
});
it('uses local R2 conditional writes and authenticates object name', async () => {
  const { env } = setup();
  const local = runtimeEnv as unknown as { BACKUPS: R2Bucket };
  expect(local.BACKUPS).toBeDefined();
  env.BACKUPS = local.BACKUPS;
  env.ENVIRONMENT = 'integration-' + crypto.randomUUID();
  const [first, second] = await Promise.all([
    createBackup(env, Date.UTC(2026, 9, 22)),
    createBackup(env, Date.UTC(2026, 9, 22)),
  ]);
  expect(first).toBe(second);
  expect((await listBackups(env)).length).toBe(1);
  expect((await readBackup(env, first)).guilds.length).toBe(1);
  const other = first.replace('2026-10-22', '2026-10-23');
  await local.BACKUPS.put(
    other,
    await (await local.BACKUPS.get(first))!.text(),
  );
  await expect(readBackup(env, other)).rejects.toThrow();
  await expect(
    readBackup({ ...env, DISCORD_APPLICATION_ID: '100000000000000099' }, first),
  ).rejects.toThrow();
});
