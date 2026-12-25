import type { Command, Env, Job } from './types';
import { allowedGuilds, guildStub } from './types';
import { createBackup } from './backup';
import { monitor, recordIssue } from './monitor';
import { consumeDeadLetters, processOperations } from './operations';
export { GuildMap } from './guild';
export { DiscordRest } from './discord';
const idPattern = /^\d{17,20}$/;
const reply = (content: string, confirmation?: string) =>
  Response.json({
    type: 4,
    data: {
      content,
      flags: 64,
      ...(confirmation
        ? {
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 2,
                    style: 4,
                    label: '案内と設定を削除',
                    custom_id: 'map-remove:' + confirmation,
                  },
                ],
              },
            ],
          }
        : {}),
    },
  });
function fromHex(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(value.match(/.{2}/g) ?? [], (s) => parseInt(s, 16));
}
export async function verifySignature(
  body: Uint8Array<ArrayBufferLike>,
  timestamp: string,
  signature: string,
  key: string,
  now = Date.now(),
): Promise<boolean> {
  if (
    !/^\d+$/.test(timestamp) ||
    Math.abs(now - Number(timestamp) * 1000) > 300000 ||
    !/^[a-f\d]{128}$/i.test(signature) ||
    !/^[a-f\d]{64}$/i.test(key)
  )
    return false;
  try {
    const publicKey = await crypto.subtle.importKey(
      'raw',
      fromHex(key),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    const prefix = new TextEncoder().encode(timestamp);
    const message = new Uint8Array(prefix.length + body.length);
    message.set(prefix);
    message.set(body, prefix.length);
    return await crypto.subtle.verify(
      'Ed25519',
      publicKey,
      fromHex(signature),
      message,
    );
  } catch {
    return false;
  }
}
async function readBounded(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers.get('content-length')) > 65536)
    throw new Error('large');
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 65536) {
      await reader.cancel();
      throw new Error('large');
    }
    chunks.push(value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}
type Option = {
  name: string;
  type: number;
  value?: unknown;
  options?: Option[];
};
type Interaction = {
  type: number;
  id: string;
  application_id: string;
  guild_id?: string;
  member?: { permissions?: string; user?: { id?: string } };
  data?: {
    name?: string;
    custom_id?: string;
    options?: Option[];
    resolved?: {
      channels?: Record<
        string,
        { id: string; type: number; guild_id?: string }
      >;
    };
  };
};
function parseCommand(i: Interaction): Command {
  if (
    !i.guild_id ||
    !idPattern.test(i.guild_id) ||
    !idPattern.test(i.id) ||
    !i.member?.user?.id ||
    !idPattern.test(i.member.user.id)
  )
    throw new Error('invalid');
  const command: Command = {
    id: i.id,
    guildId: i.guild_id,
    userId: i.member.user.id,
    action: 'status',
  };
  if (i.type === 3) {
    const custom = i.data?.custom_id;
    if (!custom?.startsWith('map-remove:') || custom.length > 100)
      throw new Error('invalid');
    return {
      ...command,
      action: 'confirm-remove',
      confirmation: custom.slice(11),
    };
  }
  if (i.type !== 2 || i.data?.name !== 'map') throw new Error('invalid');
  const sub = i.data.options?.[0];
  if (!sub) throw new Error('invalid');
  let options = sub.options ?? [];
  if (sub.name === 'exclude') {
    const op = options[0];
    if (op?.name !== 'add' && op?.name !== 'remove') throw new Error('invalid');
    command.action = op.name === 'add' ? 'exclude-add' : 'exclude-remove';
    options = op.options ?? [];
  } else if (
    ['setup', 'refresh', 'status', 'disable', 'remove'].includes(sub.name)
  )
    command.action = sub.name as Command['action'];
  else throw new Error('invalid');
  if (['setup', 'exclude-add', 'exclude-remove'].includes(command.action)) {
    const channel = options.find((o) => o.name === 'channel')?.value;
    if (typeof channel !== 'string' || !idPattern.test(channel))
      throw new Error('invalid');
    const resolved = i.data.resolved?.channels?.[channel];
    if (
      resolved &&
      (resolved.id !== channel ||
        (resolved.guild_id && resolved.guild_id !== i.guild_id))
    )
      throw new Error('invalid');
    if (
      resolved &&
      command.action === 'setup' &&
      ![0, 5].includes(resolved.type)
    )
      throw new Error('invalid');
    command.channelId = channel;
  }
  return command;
}
export async function interactions(
  request: Request,
  env: Env,
): Promise<Response> {
  if (
    !request.headers
      .get('content-type')
      ?.toLowerCase()
      .startsWith('application/json')
  )
    return new Response('Unsupported media type', { status: 415 });
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = await readBounded(request);
  } catch {
    return new Response('Request too large', { status: 413 });
  }
  if (
    !(await verifySignature(
      bytes,
      request.headers.get('x-signature-timestamp') ?? '',
      request.headers.get('x-signature-ed25519') ?? '',
      env.DISCORD_PUBLIC_KEY,
    ))
  )
    return new Response('Unauthorized', { status: 401 });
  let i: Interaction;
  try {
    i = JSON.parse(new TextDecoder().decode(bytes));
    if (!i || typeof i !== 'object') throw new Error();
  } catch {
    return new Response('Invalid JSON', { status: 400 });
  }
  if (i.application_id !== env.DISCORD_APPLICATION_ID)
    return new Response('Unauthorized', { status: 401 });
  if (i.type === 1) return Response.json({ type: 1 });
  try {
    const permissions = BigInt(i.member?.permissions ?? '0');
    if (!(permissions & (8n | 32n)))
      return reply('サーバー管理権限が必要です。');
    if (!i.guild_id || !allowedGuilds(env).includes(i.guild_id))
      return reply('このサーバーでは利用できません。');
    const command = parseCommand(i);
    if (env.EMERGENCY_STOP === 'true' && command.action !== 'status')
      return reply('保守中です。設定変更・更新要求は停止しています。');
    if (command.action === 'setup') {
      const now = Date.now();
      await env.REGISTRY_DB.prepare(
        "INSERT INTO registry(guild_id,state,generation,next_due_at,updated_at) VALUES(?,'pending',0,?,?) ON CONFLICT(guild_id) DO NOTHING",
      )
        .bind(command.guildId, now, now)
        .run();
    }
    const result = await guildStub(env, command.guildId).accept(command);
    return reply(result.content, result.confirmation);
  } catch {
    console.warn(JSON.stringify({ event: 'interaction_rejected' }));
    return reply(
      '要求を処理できませんでした。設定または状態を確認して再試行してください。',
    );
  }
}
export async function dispatchScheduled(
  env: Env,
  now = Date.now(),
): Promise<boolean> {
  const allowed = allowedGuilds(env);
  if (env.EMERGENCY_STOP === 'true' || !allowed.length) return false;
  const placeholders = allowed.map(() => '?').join(',');
  const rows = await env.REGISTRY_DB.prepare(
    "SELECT guild_id,state,next_due_at,updated_at FROM registry WHERE state IN ('active','pending') AND next_due_at<=? AND guild_id IN (" +
      placeholders +
      ') ORDER BY next_due_at,guild_id LIMIT 100',
  )
    .bind(now, ...allowed)
    .all<{
      guild_id: string;
      state: string;
      next_due_at: number;
      updated_at: number;
    }>();
  let failed = false;
  for (const row of rows.results) {
    try {
      if (row.state === 'pending') {
        const snapshot = await guildStub(env, row.guild_id).snapshot();
        if (snapshot.state === 'active') {
          await env.REGISTRY_DB.prepare(
            "UPDATE registry SET state='active',updated_at=? WHERE guild_id=? AND state='pending'",
          )
            .bind(now, row.guild_id)
            .run();
        } else if (now - row.updated_at > 86400000) {
          await env.REGISTRY_DB.prepare(
            "DELETE FROM registry WHERE guild_id=? AND state='pending' AND updated_at=?",
          )
            .bind(row.guild_id, row.updated_at)
            .run();
          continue;
        } else continue;
      }
      const job: Job = {
        guildId: row.guild_id,
        id: row.guild_id + ':' + row.next_due_at,
        scheduledAt: row.next_due_at,
      };
      await env.MAP_UPDATES.send(job);
      // Send first: a crash can duplicate delivery, but cannot lose an interval.
      await env.REGISTRY_DB.prepare(
        'UPDATE registry SET next_due_at=?,updated_at=? WHERE guild_id=? AND next_due_at=?',
      )
        .bind(
          (Math.floor(now / 300000) + 1) * 300000,
          now,
          row.guild_id,
          row.next_due_at,
        )
        .run();
    } catch {
      console.warn(JSON.stringify({ event: 'schedule_delivery_failed' }));
      failed = true;
    }
  }
  return failed;
}
export async function consumeQueue(
  batch: MessageBatch<Job>,
  env: Env,
): Promise<void> {
  if (batch.queue?.endsWith('-dlq')) return consumeDeadLetters(batch, env);
  const allowed = allowedGuilds(env);
  let delayed = false;
  for (const message of batch.messages) {
    const job = message.body;
    if (
      !job ||
      typeof job.id !== 'string' ||
      job.id.length > 100 ||
      !idPattern.test(job.guildId) ||
      !Number.isFinite(job.scheduledAt) ||
      !allowed.includes(job.guildId)
    ) {
      message.ack();
      continue;
    }
    if (env.EMERGENCY_STOP === 'true') {
      message.retry({ delaySeconds: 300 });
      continue;
    }
    if (message.timestamp && Date.now() - message.timestamp.getTime() >= 900000)
      delayed = true;
    try {
      await guildStub(env, job.guildId).enqueue(job);
      message.ack();
    } catch {
      message.retry({ delaySeconds: 30 });
    }
  }
  if (delayed) await recordIssue(env, 'queue_delayed', Date.now());
}
export async function scheduledWork(env: Env, cron: string, now: number) {
  if (cron === '* * * * *') {
    await processOperations(env, now);
    return;
  }
  if (cron === '17 * * * *') {
    if (env.EMERGENCY_STOP === 'true' || !allowedGuilds(env).length) return;
    try {
      await createBackup(env, now);
      await env.REGISTRY_DB.prepare(
        "DELETE FROM monitor_events WHERE code='backup_failed'",
      ).run();
    } catch {
      await recordIssue(env, 'backup_failed', now);
      console.error(JSON.stringify({ event: 'backup_failed' }));
    }
    return;
  }
  let failed;
  try {
    failed = await dispatchScheduled(env, now);
  } catch {
    failed = true;
  }
  if (failed) await recordIssue(env, 'dispatch_failed', now);
  await monitor(env, now);
}
export default {
  async fetch(
    request: Request,
    env: Env,
    ctx?: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/healthz' && request.method === 'GET')
      return Response.json({ ok: true });
    if (url.pathname !== '/interactions')
      return new Response('Not found', { status: 404 });
    if (request.method !== 'POST')
      return new Response('Method not allowed', {
        status: 405,
        headers: { Allow: 'POST' },
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        interactions(request, env),
        new Promise<Response>((resolve) => {
          timer = setTimeout(() => {
            ctx?.waitUntil(recordIssue(env, 'interaction_timeout', Date.now()));
            resolve(new Response('Request timeout', { status: 503 }));
          }, 2400);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  },
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await scheduledWork(env, controller.cron, controller.scheduledTime);
  },
  async queue(batch: MessageBatch<Job>, env: Env): Promise<void> {
    await consumeQueue(batch, env);
  },
} satisfies ExportedHandler<Env, Job>;
