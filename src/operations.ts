import { createBackup, listBackups, readBackup } from './backup';
import { recordIssue, testNotification, reference } from './monitor';
import { allowedGuilds, guildStub, type Env, type Job } from './types';

const errors = new Set([
  'guild_mismatch_or_not_allowed',
  'guild_not_allowed',
  'generation_conflict',
  'newer_recovery_evidence',
  'maintenance_required',
  'work_in_progress',
  'recovery_precondition_failed',
  'operation_not_found',
  'channel_guild_mismatch',
  'message_verification_failed',
  'matching_message_exists',
  'page_conflict',
  'recovery_race',
  'ambiguous_marker',
  'rate_limited',
  'discord_read_failed',
  'missing_permissions',
  'bot_unauthorized',
  'discord_unavailable',
  'invalid_action',
  'invalid_input',
  'apply_required',
  'scope_mismatch',
  'job_expired',
  'backup_guild_missing',
  'retry_unavailable',
  'backup_unavailable',
  'alert_test_failed',
  'maintenance_paused',
  'no_matching_backup',
  'backup_failed',
]);
function guild(env: Env, value: unknown) {
  if (typeof value !== 'string' || !allowedGuilds(env).includes(value))
    throw new Error('guild_not_allowed');
  return value;
}
function field(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 256)
    throw new Error('invalid_input');
  return value;
}
function generation(v: unknown) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)
    throw new Error('invalid_input');
  return v;
}
function checkApply(job: Record<string, unknown>) {
  if (job.apply !== true) throw new Error('apply_required');
}

async function loadSnapshot(env: Env, name: string) {
  try {
    return await readBackup(env, name);
  } catch {
    throw new Error('backup_unavailable');
  }
}

export async function runOperation(
  env: Env,
  job: Record<string, unknown>,
  now: number,
) {
  if (job.environment !== env.ENVIRONMENT) throw new Error('scope_mismatch');
  switch (job.action) {
    case 'test-alert':
      checkApply(job);
      try {
        await testNotification(env);
      } catch {
        throw new Error('alert_test_failed');
      }
      return { sent: true };
    case 'list':
      return { keys: await listBackups(env) };
    case 'backup': {
      try {
        return { key: await createBackup(env, now, true) };
      } catch {
        await recordIssue(env, 'backup_failed', now);
        throw new Error('backup_failed');
      }
    }
    case 'inspect': {
      const copy = await loadSnapshot(env, field(job.key));
      const allowed = allowedGuilds(env);
      const guilds = copy.guilds
        .filter(
          (g) =>
            allowed.includes(g.config.guildId) &&
            (job.guildId === undefined || job.guildId === g.config.guildId),
        )
        .map((g) => ({
          guildId: g.config.guildId,
          channelId: g.config.channelId,
          generation: g.config.generation,
          state: g.state,
          pages: g.pages.length,
          unresolved: g.operations.length,
        }));
      if (job.guildId !== undefined && !guilds.length)
        throw new Error('backup_guild_missing');
      return { createdAt: copy.createdAt, guilds };
    }
    case 'restore': {
      checkApply(job);
      if (env.EMERGENCY_STOP !== 'true')
        throw new Error('maintenance_required');
      const id = guild(env, job.guildId);
      const copy = await loadSnapshot(env, field(job.key));
      const snapshot = copy.guilds.find((g) => g.config.guildId === id);
      if (!snapshot) throw new Error('backup_guild_missing');
      return await guildStub(env, id).importBackup(
        id,
        snapshot,
        generation(job.generation),
      );
    }
    case 'review': {
      const id = guild(env, job.guildId);
      return {
        ...(await guildStub(env, id).review(id)),
        reference: await reference(id),
      };
    }
    case 'adopt-legacy': {
      checkApply(job);
      const id = guild(env, job.guildId);
      return await guildStub(env, id).adoptLegacy(
        id,
        field(job.channelId),
        field(job.messageId),
      );
    }
    case 'adopt':
    case 'absent': {
      checkApply(job);
      const id = guild(env, job.guildId);
      return await guildStub(env, id).resolve({
        guildId: id,
        generation: generation(job.generation),
        marker: field(job.marker),
        ...(job.action === 'absent'
          ? { confirmAbsent: true }
          : { messageId: field(job.messageId) }),
      });
    }
    case 'failures': {
      const { results } = await env.REGISTRY_DB.prepare(
        'SELECT id,failed_at FROM dead_letters ORDER BY failed_at LIMIT 100',
      ).all();
      return { jobs: results };
    }
    case 'retry': {
      checkApply(job);
      if (env.EMERGENCY_STOP === 'true') throw new Error('maintenance_paused');
      const row = await env.REGISTRY_DB.prepare(
        'SELECT id,guild_id,scheduled_at,failed_at FROM dead_letters WHERE id=?',
      )
        .bind(field(job.jobId))
        .first<{
          id: string;
          guild_id: string;
          scheduled_at: number;
          failed_at: number;
        }>();
      if (!row || row.id !== row.guild_id + ':' + row.scheduled_at)
        throw new Error('retry_unavailable');
      const id = guild(env, row.guild_id);
      await env.MAP_UPDATES.send({
        id: row.id,
        guildId: id,
        scheduledAt: row.scheduled_at,
      });
      await env.REGISTRY_DB.prepare(
        'DELETE FROM dead_letters WHERE id=? AND failed_at=?',
      )
        .bind(row.id, row.failed_at)
        .run();
      return { requeued: row.id };
    }
    default:
      throw new Error('invalid_action');
  }
}

// D1 write permission is the operator boundary. No public request may insert here.
// Claim a single row before side effects. An interrupted job is never replayed automatically.
export async function processOperations(env: Env, now: number) {
  const db = env.REGISTRY_DB;
  await db.batch([
    db
      .prepare('DELETE FROM operator_jobs WHERE finished_at<?')
      .bind(now - 7 * 86400000),
    db
      .prepare(
        "UPDATE operator_jobs SET state='failed',finished_at=?,result=? WHERE state='running' AND started_at<?",
      )
      .bind(
        now,
        JSON.stringify({ error: 'interrupted_check_state' }),
        now - 16 * 60000,
      ),
    db
      .prepare(
        "UPDATE operator_jobs SET state='failed',finished_at=?,result=? WHERE state='queued' AND created_at<?",
      )
      .bind(now, JSON.stringify({ error: 'job_expired' }), now - 15 * 60000),
  ]);
  const row = await db
    .prepare(
      "UPDATE operator_jobs SET state='running', started_at=? WHERE id=(SELECT id FROM operator_jobs WHERE state='queued' AND created_at<=? ORDER BY created_at,id LIMIT 1) AND state='queued' RETURNING id,payload",
    )
    .bind(now, now)
    .first<{ id: string; payload: string }>();
  if (!row) return;
  let state = 'done',
    result: unknown;
  try {
    result = await runOperation(env, JSON.parse(row.payload), now);
  } catch (error) {
    state = 'failed';
    const code =
      error instanceof Error && errors.has(error.message)
        ? error.message
        : 'operation_failed';
    result = { error: code };
  }
  await db
    .prepare(
      "UPDATE operator_jobs SET state=?,finished_at=?,result=? WHERE id=? AND state='running'",
    )
    .bind(state, Date.now(), JSON.stringify(result), row.id)
    .run();
}

export async function consumeDeadLetters(batch: MessageBatch<Job>, env: Env) {
  for (const message of batch.messages) {
    const job = message.body;
    if (
      !job ||
      !/^\d{17,20}$/.test(job.guildId) ||
      !Number.isSafeInteger(job.scheduledAt) ||
      job.id !== job.guildId + ':' + job.scheduledAt
    ) {
      console.warn(JSON.stringify({ event: 'invalid_dead_letter' }));
      message.ack();
      continue;
    }
    try {
      await env.REGISTRY_DB.prepare(
        'INSERT OR IGNORE INTO dead_letters(id,guild_id,scheduled_at,failed_at) VALUES(?,?,?,?)',
      )
        .bind(job.id, job.guildId, job.scheduledAt, Date.now())
        .run();
      message.ack();
    } catch {
      message.retry({ delaySeconds: 300 });
    }
  }
}
