import type { Env } from './types';
type MonitorEnv = Env;
type Issue =
  | 'interaction_timeout'
  | 'dispatch_failed'
  | 'dead_letter'
  | 'backup_failed'
  | 'queue_delayed';
const codes: Issue[] = [
  'interaction_timeout',
  'dispatch_failed',
  'dead_letter',
  'backup_failed',
  'queue_delayed',
];
const MINUTE = 60_000;
const summaries: Record<string, string> = {
  interaction_timeout:
    '操作受付が制限時間を超過しました。Workersの応答時間を確認してください。',
  dispatch_failed:
    '定期配送の失敗または実行間隔の超過を検出しました。CronとQueueを確認してください。',
  dead_letter: '未処理の配送失敗があります。原因を修復して再投入してください。',
  backup_failed: 'バックアップに失敗しました。保存先と権限を確認してください。',
  queue_delayed:
    '更新要求の配送が遅延しています。Queueの滞留を確認してください。',
  bot_unauthorized:
    'Bot認証が失敗しました。トークンを確認して送信を再開してください。',
  missing_permissions:
    'Botの権限が不足しています。対象サーバーの権限を修復してください。',
  missing_target_permissions:
    '案内先の閲覧・投稿・履歴権限を確認してください。',
  invalid_target_channel:
    '案内先が無効です。setupで投稿先を再設定してください。',
  uncertain_post_requires_review:
    '投稿結果が未確定です。操作台帳と既存の案内を照合してください。',
  message_verification_failed:
    '既存の案内を検証できません。投稿者とメッセージIDを確認してください。',
  recovery_precondition_failed:
    '復旧の前提条件を満たしていません。設定と操作台帳を確認してください。',
  rate_limited:
    'API制限による更新遅延が続いています。処理頻度と待機状態を確認してください。',
  discord_unavailable:
    'Discord通信障害による更新遅延が続いています。接続と再試行状態を確認してください。',
  stale: '15分以上更新が成功していません。statusと更新処理を確認してください。',
  unknown: '更新エラーを検出しました。管理者用statusで状態を確認してください。',
};
function prefix(env: Env): string {
  const name = ['staging', 'production', 'local', 'test'].includes(
    env.ENVIRONMENT,
  )
    ? env.ENVIRONMENT
    : 'unknown';
  return 'Channel Map [' + name + ']: ';
}

function webhook(env: MonitorEnv): string | undefined {
  if (!env.ALERT_WEBHOOK_URL) return;
  const u = new URL(env.ALERT_WEBHOOK_URL);
  if (
    u.protocol !== 'https:' ||
    u.hostname !== 'discord.com' ||
    u.port ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !/^\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+$/.test(u.pathname)
  )
    throw new Error('Invalid alert endpoint');
  u.searchParams.set('wait', 'true');
  return u.href;
}
class WebhookLimit extends Error {
  constructor(public waitMs: number) {
    super('Webhook rate limited');
  }
}
async function deliver(url: string, text: string): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }),
  });
  await response.body?.cancel();
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After'));
    throw new WebhookLimit(
      Number.isFinite(seconds) && seconds > 0
        ? Math.ceil(seconds * 1000)
        : MINUTE,
    );
  }
  if (!response.ok) throw new Error('Notification delivery failed');
}
export async function testNotification(env: MonitorEnv): Promise<void> {
  const url = webhook(env);
  if (!url) throw new Error('Alert endpoint is not configured');
  await deliver(url, prefix(env) + '通知テスト');
}
export async function recordIssue(
  env: Env,
  code: Issue,
  now: number,
): Promise<void> {
  if (!codes.includes(code)) throw new Error('Invalid monitoring issue');
  await env.REGISTRY_DB.prepare(
    'INSERT INTO monitor_events(code,expires_at) VALUES(?,?) ON CONFLICT(code) DO UPDATE SET expires_at=excluded.expires_at',
  )
    .bind(
      code,
      code === 'backup_failed' ? Number.MAX_SAFE_INTEGER : now + 15 * MINUTE,
    )
    .run();
}
export async function reference(id: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(id),
  );
  return [...new Uint8Array(hash)]
    .slice(0, 4)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
export async function monitor(env: MonitorEnv, now: number): Promise<void> {
  const db = env.REGISTRY_DB;
  const desired = new Map<string, string>();
  const previous = await db
    .prepare("SELECT value FROM monitor_clock WHERE key='scheduler'")
    .first<{ value: number }>();
  if (previous && now - previous.value > 15 * MINUTE)
    await recordIssue(env, 'dispatch_failed', now);
  await db
    .prepare(
      "INSERT INTO monitor_clock(key,value) VALUES('scheduler',?) ON CONFLICT(key) DO UPDATE SET value=MAX(value,excluded.value)",
    )
    .bind(now)
    .run();
  await db
    .prepare('DELETE FROM monitor_events WHERE expires_at<=?')
    .bind(now)
    .run();
  const events = await db
    .prepare('SELECT code FROM monitor_events WHERE expires_at>?')
    .bind(now)
    .all<{ code: Issue }>();
  for (const event of events.results)
    if (codes.includes(event.code) && event.code !== 'dead_letter')
      desired.set(
        (event.code === 'backup_failed' ? 'persistent:' : 'event:') +
          event.code,
        summaries[event.code]!,
      );
  const dead = await db
    .prepare('SELECT COUNT(*) AS count FROM dead_letters')
    .first<{ count: number }>();
  if (dead && dead.count > 0)
    desired.set('persistent:dead_letter', summaries.dead_letter!);
  await db
    .prepare(
      "DELETE FROM monitor_guilds WHERE guild_id NOT IN (SELECT guild_id FROM registry WHERE state NOT IN ('removed','disabled'))",
    )
    .run();
  await db
    .prepare(
      "INSERT OR IGNORE INTO monitor_guilds(guild_id,first_seen) SELECT guild_id,MIN(?,updated_at) FROM registry WHERE state NOT IN ('removed','disabled')",
    )
    .bind(now)
    .run();
  const guilds = await db
    .prepare(
      "SELECT guild_id,state,last_success_at,error,first_seen FROM registry JOIN monitor_guilds USING(guild_id) WHERE state NOT IN ('removed','disabled') LIMIT 100",
    )
    .all<{
      guild_id: string;
      state: string;
      last_success_at: number | null;
      error: string | null;
      first_seen: number;
    }>();
  for (const guild of guilds.results) {
    const stale =
      now - (guild.last_success_at ?? guild.first_seen) >= 15 * MINUTE;
    if (
      (guild.error &&
        !['rate_limited', 'discord_unavailable'].includes(guild.error)) ||
      stale ||
      guild.state === 'error'
    ) {
      const label =
        'サーバー ' +
        (await reference(guild.guild_id)) +
        ': ' +
        (guild.error
          ? Object.hasOwn(summaries, guild.error)
            ? summaries[guild.error]
            : summaries.unknown
          : summaries.stale);
      desired.set('guild:' + guild.guild_id, label);
    }
  }
  for (const [key, label] of desired)
    await db
      .prepare(
        'INSERT INTO monitor_incidents(incident_key,label,active,updated_at) VALUES(?,?,1,?) ON CONFLICT(incident_key) DO UPDATE SET active=1,notified=CASE WHEN label!=excluded.label THEN 0 ELSE notified END,revision=revision+CASE WHEN active=0 OR label!=excluded.label THEN 1 ELSE 0 END,attempts=CASE WHEN active=0 OR label!=excluded.label THEN 0 ELSE attempts END,next_attempt=CASE WHEN active=0 OR label!=excluded.label THEN 0 ELSE next_attempt END,label=excluded.label,updated_at=excluded.updated_at',
      )
      .bind(key, label, now)
      .run();
  const existing = await db
    .prepare(
      'SELECT incident_key FROM monitor_incidents WHERE active=1 LIMIT 200',
    )
    .all<{ incident_key: string }>();
  // notified is the last delivered state. -1 preserves a missed alert when
  // the condition clears during a Webhook outage, until a summary is sent.
  for (const row of existing.results)
    if (!desired.has(row.incident_key))
      await db
        .prepare(
          'UPDATE monitor_incidents SET active=0,notified=CASE WHEN notified=0 AND attempts>0 THEN -1 ELSE notified END,revision=revision+1,attempts=0,next_attempt=0,updated_at=? WHERE incident_key=? AND active=1',
        )
        .bind(now, row.incident_key)
        .run();
  await db
    .prepare(
      'DELETE FROM monitor_incidents WHERE active=0 AND notified=0 AND updated_at<?',
    )
    .bind(now - 7 * 86400000)
    .run();
  let url: string | undefined;
  try {
    url = webhook(env);
  } catch {
    console.warn(JSON.stringify({ event: 'alert_endpoint_invalid' }));
    return;
  }
  if (!url) return;
  const cooldown = await db
    .prepare("SELECT value FROM monitor_clock WHERE key='webhook'")
    .first<{ value: number }>();
  if (cooldown && cooldown.value > now) return;
  const pending = await db
    .prepare(
      'SELECT incident_key,label,active,notified,revision,attempts FROM monitor_incidents WHERE active!=notified AND next_attempt<=? ORDER BY updated_at LIMIT 5',
    )
    .bind(now)
    .all<{
      incident_key: string;
      label: string;
      active: number;
      notified: number;
      revision: number;
      attempts: number;
    }>();
  for (const row of pending.results) {
    const claim = await db
      .prepare(
        'UPDATE monitor_incidents SET next_attempt=? WHERE incident_key=? AND revision=? AND next_attempt<=?',
      )
      .bind(now + MINUTE, row.incident_key, row.revision, now)
      .run();
    if (!claim.meta.changes) continue;
    try {
      await deliver(
        url,
        prefix(env) +
          (row.notified === -1 && !row.active ? '【初報未達】' : '') +
          (row.active
            ? '【要対応】'
            : row.incident_key.startsWith('event:')
              ? '【過去15分間の再発記録なし・復旧未確認】'
              : '【監視条件解消】') +
          row.label,
      );
      await db
        .prepare(
          'UPDATE monitor_incidents SET notified=?,attempts=0 WHERE incident_key=? AND revision=?',
        )
        .bind(row.active, row.incident_key, row.revision)
        .run();
    } catch (error) {
      console.warn(JSON.stringify({ event: 'alert_delivery_failed' }));
      if (error instanceof WebhookLimit) {
        await db
          .prepare(
            'UPDATE monitor_incidents SET attempts=attempts+1 WHERE incident_key=? AND revision=?',
          )
          .bind(row.incident_key, row.revision)
          .run();
        await db
          .prepare(
            "INSERT INTO monitor_clock(key,value) VALUES('webhook',?) ON CONFLICT(key) DO UPDATE SET value=MAX(value,excluded.value)",
          )
          .bind(now + error.waitMs)
          .run();
        break;
      }
      const delay = Math.min(
        60 * MINUTE,
        MINUTE * 2 ** Math.min(row.attempts, 6),
      );
      await db
        .prepare(
          'UPDATE monitor_incidents SET attempts=attempts+1,next_attempt=? WHERE incident_key=? AND revision=?',
        )
        .bind(now + delay, row.incident_key, row.revision)
        .run();
    }
  }
}
