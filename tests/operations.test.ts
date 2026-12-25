import { env, runInDurableObject } from 'cloudflare:test';
import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import { consumeQueue, scheduledWork } from '../src/index';
import { readBackup, createBackup, listBackups } from '../src/backup';
import { GuildMap, type State } from '../src/guild';
import { processOperations, runOperation } from '../src/operations';
import { guildStub, type Env, type Job } from '../src/types';
import registry from '../migrations/0001_registry.sql?raw';
import operations from '../migrations/0002_operations.sql?raw';
import monitor from '../migrations/0003_monitor.sql?raw';

const bindings = env as unknown as Env;
const guildId = '100000000000000001',
  channelId = '200000000000000001',
  messageId = '300000000000000001';
const marker = '[channel-map:12345678-1234-4234-8234-123456789abc]';
const app = {
  ...bindings,
  BACKUP_KEY: btoa('t'.repeat(32)),
  ENVIRONMENT: 'test',
};
const db = app.REGISTRY_DB;
const base = { environment: 'test', guildId };
const message = {
  channel_id: channelId,
  id: messageId,
  author: { id: app.DISCORD_APPLICATION_ID },
  content: 'map\n' + marker,
};
const now = Date.now();
const query = async (id: string) =>
  db
    .prepare('SELECT state,result FROM operator_jobs WHERE id=?')
    .bind(id)
    .first<{ state: string; result: string }>();
async function insert(payload: object) {
  const id = crypto.randomUUID();
  await db
    .prepare('INSERT INTO operator_jobs(id,payload,created_at) VALUES(?,?,?)')
    .bind(id, JSON.stringify(payload), now)
    .run();
  return id;
}
beforeEach(async () => {
  for (const sql of [registry, operations, monitor])
    for (const s of sql.split(';').filter((v) => v.trim()))
      await db.prepare(s).run();
  for (const name of [
    'registry',
    'dead_letters',
    'operator_jobs',
    'monitor_events',
    'monitor_incidents',
    'monitor_clock',
    'monitor_guilds',
  ])
    await db.prepare('DELETE FROM ' + name).run();
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('Unexpected request'),
  );
});
afterEach(() => vi.restoreAllMocks());

it('runs the encrypted snapshot through real R2, D1 and DO storage, restores disabled and reuses the verified ID', async () => {
  const stub = guildStub(app, guildId);
  await stub.accept({
    id: crypto.randomUUID(),
    userId: '1',
    action: 'setup',
    channelId,
    guildId,
  });
  await runInDurableObject(stub, async (_, ctx) => {
    const state = await ctx.storage.get<State>('guild-state');
    await ctx.storage.deleteAlarm();
    await ctx.storage.put('guild-state', {
      ...state,
      requests: [],
      pages: [{ channelId, messageId, index: 0, hash: '', marker }],
    });
  });
  const key = await createBackup(app, now, true);
  const copy = await readBackup(app, key);
  expect(copy.guilds).toHaveLength(1);
  expect(JSON.stringify(copy)).not.toMatch(/receipts|confirmation|token/i);
  const restore = {
    ...base,
    action: 'restore',
    key,
    apply: true,
    generation: 0,
  };
  await expect(runOperation(app, restore, now)).rejects.toThrow(
    'maintenance_required',
  );
  await db
    .prepare(
      "INSERT INTO registry(guild_id,state,generation,next_due_at,updated_at) VALUES(?,'active',42,1,1)",
    )
    .bind(guildId)
    .run();
  await runInDurableObject(stub, async (_, ctx) => {
    await ctx.storage.delete('guild-state');
    const instance = new GuildMap(ctx, { ...app, EMERGENCY_STOP: 'true' });
    const request = vi.fn(async (method: string, path: string) => {
      expect(method).toBe('GET');
      return {
        status: 200,
        data: path.endsWith('/roles')
          ? [{ id: guildId, permissions: '66560' }]
          : path.includes('/members/')
            ? { roles: [] }
            : path.endsWith('?limit=100')
              ? [message]
              : {
                  id: channelId,
                  type: 0,
                  guild_id: guildId,
                  permission_overwrites: [],
                },
      };
    });
    Object.defineProperty(instance, 'request', { value: request });
    const result = await instance.importBackup(guildId, copy.guilds[0], 0);
    expect(result).toMatchObject({
      state: 'disabled',
      generation: 43,
      pages: 1,
      projection: 'synced',
    });
    expect((await instance.review(guildId)).pages[0].messageId).toBe(messageId);
    expect((await instance.snapshot()).pending).toBe(0);
    await expect(
      instance.importBackup(guildId, copy.guilds[0], 0),
    ).rejects.toThrow('generation_conflict');
    expect(request).toHaveBeenCalledTimes(4);
    const row = await db
      .prepare('SELECT generation,state FROM registry WHERE guild_id=?')
      .bind(guildId)
      .first();
    expect(row).toEqual({ generation: 43, state: 'disabled' });
    await ctx.storage.deleteAlarm();
  });
});

it('reads only the requested environment and claims a test notification once even on duplicate Cron', async () => {
  const configured = {
    ...app,
    ALERT_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/test_token',
  };
  vi.mocked(fetch).mockImplementation(
    async () => new Response(null, { status: 204 }),
  );
  const id = await insert({
    environment: 'test',
    action: 'test-alert',
    apply: true,
  });
  await Promise.all([
    processOperations(configured, now),
    processOperations(configured, now),
  ]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((await query(id))?.state).toBe('done');
  for (const body of [
    { environment: 'production', action: 'test-alert', apply: true },
    { environment: 'test', action: 'test-alert' },
  ]) {
    const id = await insert(body);
    await scheduledWork(configured, '* * * * *', now);
    expect((await query(id))?.state).toBe('failed');
  }
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('does not replay expired or interrupted jobs or expose secrets in failure details', async () => {
  const id = await insert({ ...base, action: 'test-alert', apply: true });
  await db
    .prepare("UPDATE operator_jobs SET state='running',started_at=? WHERE id=?")
    .bind(now - 17 * 60000, id)
    .run();
  const queued = await insert({ ...base, action: 'test-alert', apply: true });
  await processOperations(app, now + 20 * 60000);
  expect((await query(id))?.result).toContain('interrupted_check_state');
  expect((await query(queued))?.result).toContain('job_expired');
  expect(fetch).not.toHaveBeenCalled();
  const test = await insert({ ...base, action: 'test-alert', apply: true });
  await processOperations(
    {
      ...app,
      ALERT_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/test_token',
    },
    now,
  );
  expect((await query(test))?.result).toBe('{"error":"alert_test_failed"}');
});

it('durably accepts a dead letter once and only clears it after a successful retry', async () => {
  const job = { guildId, id: guildId + ':123', scheduledAt: 123 };
  const ack = vi.fn();
  const batch = {
    queue: 'channel-map-test-dlq',
    messages: [{ body: job, ack, retry: vi.fn() }],
  } as unknown as MessageBatch<Job>;
  await consumeQueue(batch, app);
  await consumeQueue(batch, app);
  expect(ack).toHaveBeenCalledTimes(2);
  expect(
    (await db.prepare('SELECT id FROM dead_letters').all()).results,
  ).toHaveLength(1);
  const body = { ...base, action: 'retry', apply: true, jobId: job.id };
  const send = vi
    .fn()
    .mockRejectedValueOnce(new Error('queue unavailable'))
    .mockResolvedValueOnce(undefined);
  const configured = { ...app, MAP_UPDATES: { send } as unknown as Queue<Job> };
  await expect(runOperation(configured, body, now)).rejects.toThrow();
  await runOperation(configured, body, now);
  expect(send).toHaveBeenLastCalledWith(job);
  expect(
    (await db.prepare('SELECT id FROM dead_letters').all()).results,
  ).toHaveLength(0);
});

it('records failure of a daily capture and clears it on the next successful backup', async () => {
  const scoped = { ...app, ENVIRONMENT: 'scope-' + crypto.randomUUID() };
  await scheduledWork({ ...scoped, BACKUP_KEY: '' }, '17 * * * *', now);
  expect(
    await db
      .prepare(
        "SELECT expires_at FROM monitor_events WHERE code='backup_failed'",
      )
      .first(),
  ).toBeTruthy();
  await scheduledWork(scoped, '17 * * * *', now + 3600000);
  expect(await listBackups(scoped)).toHaveLength(1);
  expect(
    await db
      .prepare(
        "SELECT expires_at FROM monitor_events WHERE code='backup_failed'",
      )
      .first(),
  ).toBeNull();
});
