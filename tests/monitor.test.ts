import { env } from 'cloudflare:test';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { monitor, recordIssue, testNotification } from '../src/monitor';
import type { Env } from '../src/types';
import migration from '../migrations/0003_monitor.sql?raw';
import operations from '../migrations/0002_operations.sql?raw';
const bindings = env as unknown as Env;
const configured = {
  ...bindings,
  ALERT_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/test_token',
};
beforeEach(async () => {
  for (const statement of (operations + '\n' + migration)
    .split(';')
    .filter((s) => s.trim()))
    await bindings.REGISTRY_DB.prepare(statement).run();
  await bindings.REGISTRY_DB.prepare('DELETE FROM monitor_incidents').run();
  await bindings.REGISTRY_DB.prepare('DELETE FROM monitor_events').run();
  await bindings.REGISTRY_DB.prepare('DELETE FROM monitor_clock').run();
  await bindings.REGISTRY_DB.prepare(
    'CREATE TABLE IF NOT EXISTS registry(guild_id TEXT PRIMARY KEY,state TEXT,last_success_at INTEGER,error TEXT,updated_at INTEGER)',
  ).run();
  await bindings.REGISTRY_DB.prepare('DELETE FROM registry').run();
  await bindings.REGISTRY_DB.prepare('DELETE FROM dead_letters').run();
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () => new Response(null, { status: 204 }),
  );
});
afterEach(() => vi.restoreAllMocks());
it('deduplicates incidents and sends a recovery', async () => {
  const now = Date.now();
  await recordIssue(bindings, 'dispatch_failed', now);
  await monitor(configured, now);
  await monitor(configured, now + 300000);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(vi.mocked(fetch).mock.calls[0]![0]).toBe(
    configured.ALERT_WEBHOOK_URL + '?wait=true',
  );
  await monitor(configured, now + 900001);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(
    JSON.parse(String(vi.mocked(fetch).mock.calls[1]![1]!.body)).content,
  ).toContain('再発記録なし・復旧未確認');
});
it('retries failed delivery with backoff', async () => {
  vi.mocked(fetch).mockRejectedValueOnce(new Error('secret failure'));
  const now = Date.now();
  await recordIssue(bindings, 'backup_failed', now);
  await monitor(configured, now);
  await monitor(configured, now + 100);
  expect(fetch).toHaveBeenCalledTimes(1);
  await monitor(configured, now + 60001);
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('rejects unsafe smoke-test endpoints', async () => {
  await expect(
    testNotification({
      ...bindings,
      ALERT_WEBHOOK_URL: 'https://evil.example/api/webhooks/1/token',
    }),
  ).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it('sends a summary when an event expired while delivery was failing', async () => {
  const now = Date.now();
  vi.mocked(fetch).mockRejectedValueOnce(new Error('unavailable'));
  await recordIssue(bindings, 'interaction_timeout', now);
  await monitor(configured, now);
  await monitor(configured, now + 900000);
  await monitor(configured, now + 1200000);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(String(vi.mocked(fetch).mock.calls[1]![1]!.body)).toContain(
    '【初報未達】【過去15分間の再発記録なし・復旧未確認】',
  );
});
it('respects webhook retry-after across incidents and scheduled runs', async () => {
  const now = Date.now();
  vi.mocked(fetch).mockImplementationOnce(
    async () =>
      new Response(null, { status: 429, headers: { 'Retry-After': '420' } }),
  );
  await recordIssue(bindings, 'backup_failed', now);
  await recordIssue(bindings, 'dispatch_failed', now);
  await monitor(configured, now);
  await monitor(configured, now + 5 * 60000);
  expect(fetch).toHaveBeenCalledTimes(1);
  await monitor(configured, now + 8 * 60000);
  expect(fetch).toHaveBeenCalledTimes(3);
});
it('alerts on never-successful guild and masks its details', async () => {
  const now = Date.now();
  await bindings.REGISTRY_DB.prepare(
    "INSERT INTO registry(guild_id,state,last_success_at,error,updated_at) VALUES(?,'active',NULL,?,?)",
  )
    .bind('999999999999999999', 'secret/raw/error', now - 900001)
    .run();
  await monitor(configured, now);
  const body = String(vi.mocked(fetch).mock.calls[0]![1]!.body);
  expect(body).not.toContain('999999999999999999');
  expect(body).not.toContain('secret/raw/error');
  expect(JSON.parse(body).allowed_mentions).toEqual({ parse: [] });
});

it('suppresses transient failures until stale, then re-notifies an escalation', async () => {
  const now = Date.now();
  await bindings.REGISTRY_DB.prepare(
    "INSERT INTO registry(guild_id,state,last_success_at,error,updated_at) VALUES('123','active',?,'rate_limited',?)",
  )
    .bind(now, now)
    .run();
  await monitor(configured, now);
  expect(fetch).not.toHaveBeenCalled();
  await monitor(configured, now + 900000);
  expect(fetch).toHaveBeenCalledTimes(1);
  await bindings.REGISTRY_DB.prepare(
    "UPDATE registry SET error='bot_unauthorized' WHERE guild_id='123'",
  ).run();
  await monitor(configured, now + 900001);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(String(vi.mocked(fetch).mock.calls[1]![1]!.body)).toContain('Bot認証');
  await monitor(configured, now + 900002);
  expect(fetch).toHaveBeenCalledTimes(2);
  await bindings.REGISTRY_DB.prepare(
    "UPDATE registry SET error=NULL,last_success_at=? WHERE guild_id='123'",
  )
    .bind(now + 900003)
    .run();
  await monitor(configured, now + 900003);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(String(vi.mocked(fetch).mock.calls[2]![1]!.body)).toContain(
    '監視条件解消',
  );
});
it('keeps dead-letter incidents active beyond the event TTL until the table is emptied', async () => {
  const now = Date.now();
  await bindings.REGISTRY_DB.prepare(
    "INSERT INTO dead_letters(id,guild_id,scheduled_at,failed_at) VALUES('job','1',1,1)",
  ).run();
  await recordIssue(bindings, 'dead_letter', now);
  await monitor(configured, now);
  for (let i = 1; i <= 4; i++) await monitor(configured, now + i * 300000);
  expect(fetch).toHaveBeenCalledTimes(1);
  await bindings.REGISTRY_DB.prepare('DELETE FROM dead_letters').run();
  await monitor(configured, now + 1200001);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(String(vi.mocked(fetch).mock.calls[1]![1]!.body)).toContain(
    '監視条件解消',
  );
});
it('uses a safe environment label instead of untrusted settings', async () => {
  await recordIssue(bindings, 'backup_failed', Date.now());
  await monitor({ ...configured, ENVIRONMENT: '@everyone secret' }, Date.now());
  const body = String(vi.mocked(fetch).mock.calls[0]![1]!.body);
  expect(body).toContain('[unknown]');
  expect(body).not.toContain('@everyone');
  expect(body).not.toContain('secret');
});
