import { DurableObject } from 'cloudflare:workers';
import type { Command, Env, Job } from './types';
import { allowedGuilds } from './types';
import { validateGuildBackup, type GuildBackup } from './backup';
import { verifyRestore, verifyLegacy, recentMessages } from './restore';
import {
  permissionsForBot,
  renderMap,
  type DiscordChannel,
  type DiscordRole,
} from './map';

const DAY = 86_400_000;
const INTERVAL = 300_000;
const STATE_KEY = 'guild-state';
interface Config {
  guildId: string;
  channelId: string;
  excluded: string[];
  unvalidatedExclusions?: string[];
  enabled: boolean;
  generation: number;
}
interface Page {
  channelId: string;
  index: number;
  messageId: string;
  hash: string;
  marker: string;
}
interface Operation {
  key: string;
  channelId: string;
  index: number;
  marker: string;
  startedAt: number;
}
interface Work {
  id: string;
  generation: number;
  attempt: number;
  createdAt: number;
  dueAt: number;
}
interface Receipt {
  at: number;
  reply: Reply;
}
interface Reply {
  content: string;
  confirmation?: string;
}
interface Confirmation {
  token: string;
  userId: string;
  generation: number;
  expires: number;
}
export interface State {
  schemaVersion: 1;
  config?: Config;
  state: 'pending' | 'active' | 'disabled' | 'removing' | 'error' | 'removed';
  requests: Work[];
  pages: Page[];
  operations: Operation[];
  receipts: Record<string, Receipt>;
  completed: Record<string, number>;
  confirmation?: Confirmation;
  lastSuccessAt: number | null;
  error: string | null;
  outbox: boolean;
  removedAt?: number;
  lastScheduledAt?: number;
}
function empty(): State {
  return {
    schemaVersion: 1,
    state: 'pending',
    requests: [],
    pages: [],
    operations: [],
    receipts: {},
    completed: {},
    lastSuccessAt: null,
    error: null,
    outbox: false,
  };
}
class Failure extends Error {
  constructor(
    public code: string,
    public retryable = false,
    public retryAt?: number,
  ) {
    super(code);
  }
}
class Superseded extends Error {}
type RestResult = {
  status: number;
  data: unknown;
  retryAt?: number;
  uncertain?: boolean;
};
function discordCode(data: unknown): number | undefined {
  return data && typeof data === 'object' && 'code' in data
    ? Number(data.code)
    : undefined;
}
function apiFailure(result: RestResult): Failure {
  if (result.status === 429)
    return new Failure('rate_limited', true, result.retryAt);
  if (result.status === 401) return new Failure('bot_unauthorized');
  if (result.status === 403) return new Failure('missing_permissions');
  if (result.status >= 500 || result.status === 0)
    return new Failure('discord_unavailable', true);
  return new Failure('discord_' + result.status);
}
async function digest(content: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(content),
  );
  return Array.from(new Uint8Array(bytes), (v) =>
    v.toString(16).padStart(2, '0'),
  ).join('');
}

/** Guild state is persisted transactionally in KV on a SQLite-backed Durable Object. */
export class GuildMap extends DurableObject<Env> {
  private running = false;
  private recovering = false;

  private async read(): Promise<State> {
    return (await this.ctx.storage.get<State>(STATE_KEY)) ?? empty();
  }
  private async change<T>(
    fn: (state: State) => T,
    schedule = false,
  ): Promise<T> {
    return this.ctx.storage.transaction(async (tx) => {
      const state = (await tx.get<State>(STATE_KEY)) ?? empty();
      const now = Date.now();
      for (const [id, receipt] of Object.entries(state.receipts)) {
        if (receipt.at < now - DAY) delete state.receipts[id];
      }
      const completed = Object.entries(state.completed).sort(
        (a, b) => b[1] - a[1],
      );
      state.completed = Object.fromEntries(
        completed.filter(([, at]) => at >= now - 7 * DAY).slice(0, 100),
      );
      const value = fn(state);
      if (new TextEncoder().encode(JSON.stringify(state)).length > 110_000)
        throw new Error('state_capacity');
      await tx.put(STATE_KEY, state);
      if (schedule) {
        const alarm = await tx.getAlarm();
        if (alarm === null || alarm > now + 100) await tx.setAlarm(now + 100);
      }
      return value;
    });
  }
  private async wake(at = Date.now() + 100): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || existing > at) await this.ctx.storage.setAlarm(at);
  }
  private async guard(generation: number, removing = false): Promise<Config> {
    const state = await this.read();
    if (
      !state.config ||
      state.config.generation !== generation ||
      (removing
        ? state.state !== 'removing'
        : !state.config.enabled || state.state !== 'active')
    ) {
      throw new Superseded();
    }
    if (!allowedGuilds(this.env).includes(state.config.guildId)) {
      throw new Failure('guild_not_allowed');
    }
    return state.config;
  }

  async accept(command: Command): Promise<Reply> {
    if (
      command.action !== 'status' &&
      (this.recovering || this.env.EMERGENCY_STOP === 'true')
    )
      return { content: '保守中です。設定変更・更新要求は停止しています。' };
    // Internal RPC only: HTTP entrypoint validates Discord signature and administrator permission.
    const reply = await this.change((state): Reply => {
      const now = Date.now();
      const old = state.receipts[command.id];
      if (old && old.at > now - DAY) return old.reply;
      if (state.config && state.config.guildId !== command.guildId)
        throw new Error('guild_mismatch');
      for (const [id, receipt] of Object.entries(state.receipts)) {
        if (receipt.at < now - DAY) delete state.receipts[id];
      }
      for (const [id, at] of Object.entries(state.completed)) {
        if (at < now - 7 * DAY) delete state.completed[id];
      }
      if (
        command.action !== 'status' &&
        Object.keys(state.receipts).length >= 128
      ) {
        return {
          content:
            '1日あたりの操作上限に達しました。時間を置いて再試行してください。',
        };
      }
      let result: Reply;
      const queue = () => {
        if (!state.config) return;
        // Changes coalesce, while the command receipt still prevents duplicate acceptance.
        state.requests = [
          {
            id: command.id,
            generation: state.config.generation,
            attempt: 0,
            createdAt: now,
            dueAt: now,
          },
        ];
      };
      if (command.action === 'status') {
        result = {
          content: state.config
            ? `状態: ${state.state}\n投稿先: <#${state.config.channelId}>\n最終成功: ${state.lastSuccessAt ? new Date(state.lastSuccessAt).toISOString() : 'なし'}\n更新待ち: ${state.requests.length}\nエラー: ${state.error ?? 'なし'}`
            : '未設定です。/map setup で投稿先を設定してください。',
        };
      } else if (command.action === 'setup') {
        if (state.error === 'unresolved_operations' && state.operations.length)
          return {
            content:
              '未確定の投稿があります。運用者が復旧を完了してから再設定してください。',
          };
        if (!command.channelId)
          return { content: '投稿先を指定してください。' };
        if (state.state === 'removing')
          return { content: '削除処理中です。完了後に再設定してください。' };
        state.config = {
          guildId: command.guildId,
          channelId: command.channelId,
          excluded: state.config?.excluded ?? [],
          unvalidatedExclusions: state.config?.unvalidatedExclusions ?? [],
          enabled: true,
          generation: (state.config?.generation ?? 0) + 1,
        };
        state.state = 'active';
        state.error = null;
        delete state.confirmation;
        delete state.removedAt;
        state.outbox = true;
        queue();
        result = {
          content:
            '設定と更新要求を受け付けました。/map status で結果を確認してください。',
        };
      } else if (!state.config || state.state === 'removed') {
        result = { content: '未設定です。/map setup を実行してください。' };
      } else if (command.action === 'remove') {
        const token = crypto.randomUUID();
        state.confirmation = {
          token,
          userId: command.userId,
          generation: state.config.generation,
          expires: now + 300_000,
        };
        result = {
          content:
            '案内メッセージと設定を削除します。5分以内に確認ボタンで確定してください。',
          confirmation: token,
        };
      } else if (command.action === 'confirm-remove') {
        const confirmation = state.confirmation;
        if (
          !confirmation ||
          confirmation.token !== command.confirmation ||
          confirmation.userId !== command.userId ||
          confirmation.expires < now ||
          confirmation.generation !== state.config.generation
        ) {
          result = {
            content:
              '確認が無効または期限切れです。/map remove をやり直してください。',
          };
        } else {
          state.config.enabled = false;
          state.config.generation++;
          state.state = 'removing';
          state.error = null;
          state.outbox = true;
          delete state.confirmation;
          queue();
          result = {
            content:
              '削除要求を受け付けました。/map status で結果を確認してください。',
          };
        }
      } else if (command.action === 'disable') {
        state.config.enabled = false;
        state.config.generation++;
        state.state = 'disabled';
        state.requests = [];
        state.outbox = true;
        delete state.confirmation;
        result = { content: '自動更新を停止しました。既存の案内は残ります。' };
      } else {
        if (
          command.action === 'exclude-add' ||
          command.action === 'exclude-remove'
        ) {
          if (!command.channelId)
            return { content: '対象チャンネルを指定してください。' };
          if (command.action === 'exclude-add') {
            state.config.unvalidatedExclusions = [
              ...new Set([
                ...(state.config.unvalidatedExclusions ?? []),
                command.channelId,
              ]),
            ];
            state.config.excluded = [
              ...new Set([...state.config.excluded, command.channelId]),
            ];
          } else {
            state.config.unvalidatedExclusions = (
              state.config.unvalidatedExclusions ?? []
            ).filter((id) => id !== command.channelId);
            state.config.excluded = state.config.excluded.filter(
              (id) => id !== command.channelId,
            );
          }
          state.config.generation++;
          state.outbox = true;
          delete state.confirmation;
        }
        if (!state.config.enabled) {
          result = {
            content: '更新停止中です。再開には /map setup を実行してください。',
          };
        } else {
          state.state = 'active';
          state.error = null;
          queue();
          result = {
            content:
              '更新要求を受け付けました。/map status で結果を確認してください。',
          };
        }
      }
      if (command.action !== 'status')
        state.receipts[command.id] = { at: now, reply: result };
      return result;
    }, true);
    // An accepted command is only returned once the recovery alarm is durable.
    await this.wake();
    return reply;
  }

  async enqueue(job: Job): Promise<void> {
    if (this.recovering || this.env.EMERGENCY_STOP === 'true')
      throw new Error('maintenance_paused');
    await this.change((state) => {
      if (
        !state.config ||
        state.config.guildId !== job.guildId ||
        !state.config.enabled ||
        state.state !== 'active'
      )
        return;
      if (
        state.completed[job.id] ||
        state.requests.some((item) => item.id === job.id)
      )
        return;
      if (job.scheduledAt <= (state.lastScheduledAt ?? 0)) return;
      state.lastScheduledAt = job.scheduledAt;
      if (state.requests.length) return; // Current reconciliation reads the latest structure.
      state.requests.push({
        id: job.id,
        generation: state.config.generation,
        attempt: 0,
        createdAt: Date.now(),
        dueAt: Date.now(),
      });
    }, true);
    await this.wake();
  }

  async exportBackup(guildId: string): Promise<GuildBackup | null> {
    if (!allowedGuilds(this.env).includes(guildId))
      throw new Error('guild_not_allowed');
    const s = await this.read();
    if (!s.config || s.state === 'removed') return null;
    if (s.config.guildId !== guildId) throw new Error('guild_mismatch');
    // Never export pending command receipts, confirmations or credentials.
    return validateGuildBackup({
      schemaVersion: s.schemaVersion,
      config: s.config,
      pages: s.pages,
      operations: s.operations,
      lastSuccessAt: s.lastSuccessAt,
      state: s.state,
    });
  }

  async importBackup(guildId: string, backup: GuildBackup, generation: number) {
    if (this.env.EMERGENCY_STOP !== 'true')
      throw new Error('maintenance_required');
    const copy = validateGuildBackup(backup);
    if (copy.config.guildId !== guildId) throw new Error('guild_mismatch');
    return this.install(guildId, generation, () =>
      verifyRestore(copy, this.env.DISCORD_APPLICATION_ID, (path) =>
        this.request('GET', path),
      ),
    );
  }

  async adoptLegacy(guildId: string, channelId: string, messageId: string) {
    return this.install(guildId, 0, () =>
      verifyLegacy(
        guildId,
        channelId,
        messageId,
        this.env.DISCORD_APPLICATION_ID,
        (path) => this.request('GET', path),
      ),
    );
  }

  private async install(
    guildId: string,
    generation: number,
    verify: () => Promise<GuildBackup>,
  ) {
    if (this.running || this.recovering) throw new Error('work_in_progress');
    if (!allowedGuilds(this.env).includes(guildId))
      throw new Error('guild_not_allowed');
    this.running = this.recovering = true;
    try {
      const check = (s: State) => {
        if (
          (s.config?.generation ?? 0) !== generation ||
          (s.config && s.config.guildId !== guildId) ||
          s.state === 'removing' ||
          s.state === 'removed'
        )
          throw new Error('generation_conflict');
      };
      check(await this.read());
      const copy = await verify();
      const row = await this.env.REGISTRY_DB.prepare(
        'SELECT generation FROM registry WHERE guild_id=?',
      )
        .bind(guildId)
        .first<{ generation: number }>();
      const next =
        Math.max(copy.config.generation, generation, row?.generation ?? 0) + 1;
      if (!Number.isSafeInteger(next)) throw new Error('invalid_generation');
      await this.change((s) => {
        check(s);
        // Never discard references recorded after the snapshot was taken.
        if (
          s.pages.some(
            (p) =>
              !copy.pages.some(
                (c) => c.messageId === p.messageId && c.marker === p.marker,
              ) &&
              !copy.operations.some(
                (c) =>
                  c.marker === p.marker &&
                  c.channelId === p.channelId &&
                  c.index === p.index,
              ),
          ) ||
          s.operations.some(
            (p) =>
              ![...copy.pages, ...copy.operations].some(
                (c) => c.marker === p.marker,
              ),
          )
        )
          throw new Error('newer_recovery_evidence');
        Object.assign(s, empty(), {
          config: { ...copy.config, generation: next, enabled: false },
          state: 'disabled',
          pages: copy.pages,
          operations: copy.operations,
          lastSuccessAt: copy.lastSuccessAt,
          error: copy.operations.length ? 'unresolved_operations' : null,
          lastScheduledAt: Date.now(),
          outbox: true,
        });
        delete s.confirmation;
        delete s.removedAt;
      }, true);
      // A failed projection is retried by the alarm. The DO commit already succeeded.
      let projection = 'synced';
      try {
        await this.project();
      } catch {
        projection = 'pending';
      }
      return {
        state: 'disabled',
        generation: next,
        channelId: copy.config.channelId,
        pages: copy.pages.length,
        unresolved: copy.operations.length,
        projection,
      };
    } finally {
      this.running = this.recovering = false;
    }
  }

  async review(guildId: string) {
    const state = await this.read();
    if (
      (state.config && state.config.guildId !== guildId) ||
      !allowedGuilds(this.env).includes(guildId)
    )
      throw new Error('guild_mismatch_or_not_allowed');
    return {
      guildId,
      generation: state.config?.generation ?? 0,
      channelId: state.config?.channelId,
      state: state.state,
      pending: state.requests.length,
      operations: state.operations.map(
        ({ channelId, index, marker, startedAt }) => ({
          channelId,
          index,
          marker,
          startedAt,
        }),
      ),
      pages: state.pages.map(({ channelId, index, messageId, marker }) => ({
        channelId,
        index,
        messageId,
        marker,
      })),
    };
  }
  async resolve(input: {
    guildId: string;
    generation: number;
    marker: string;
    messageId?: string;
    confirmAbsent?: boolean;
  }) {
    if (this.running || this.recovering) throw new Error('work_in_progress');
    if (!!input.messageId === (input.confirmAbsent === true))
      throw new Error('choose_one_resolution');
    this.recovering = true;
    this.running = true;
    try {
      const state = await this.read();
      const config = state.config;
      if (
        !config ||
        config.guildId !== input.guildId ||
        config.generation !== input.generation ||
        !allowedGuilds(this.env).includes(input.guildId) ||
        state.requests.length ||
        !['error', 'disabled'].includes(state.state)
      )
        throw new Error('recovery_precondition_failed');
      const operation = state.operations.find(
        (op) => op.marker === input.marker,
      );
      if (!operation) throw new Error('operation_not_found');
      let adopted: string | undefined;
      if (input.messageId) {
        const channel = await this.get<DiscordChannel>(
          '/channels/' + operation.channelId,
        );
        if (
          channel.guild_id !== input.guildId ||
          channel.id !== operation.channelId ||
          ![0, 5].includes(channel.type)
        )
          throw new Error('channel_guild_mismatch');
        if (!/^\d{17,20}$/.test(input.messageId))
          throw new Error('invalid_message_id');
        const message = await this.get<{
          id: string;
          channel_id?: string;
          webhook_id?: string;
          content?: string;
          author?: { id?: string };
        }>('/channels/' + operation.channelId + '/messages/' + input.messageId);
        if (
          message.id !== input.messageId ||
          message.channel_id !== operation.channelId ||
          message.webhook_id ||
          message.author?.id !== this.env.DISCORD_APPLICATION_ID ||
          !message.content?.endsWith('\n' + operation.marker)
        )
          throw new Error('message_verification_failed');
        adopted = message.id;
      } else {
        const messages = await recentMessages(
          (path) => this.request('GET', path),
          input.guildId,
          operation.channelId,
          this.env.DISCORD_APPLICATION_ID,
        );
        if (
          messages.some(
            (m) =>
              m.author?.id === this.env.DISCORD_APPLICATION_ID &&
              m.content?.endsWith('\n' + operation.marker),
          )
        )
          throw new Error('matching_message_exists');
      }
      await this.change((latest) => {
        if (
          latest.config?.guildId !== input.guildId ||
          latest.config.generation !== input.generation ||
          latest.requests.length ||
          !['error', 'disabled'].includes(latest.state) ||
          !latest.operations.some((op) => op.marker === input.marker)
        )
          throw new Error('recovery_race');
        if (adopted) {
          if (
            latest.pages.some(
              (p) =>
                p.messageId === adopted ||
                (p.channelId === operation.channelId &&
                  p.index === operation.index),
            )
          )
            throw new Error('page_conflict');
          latest.pages.push({
            channelId: operation.channelId,
            index: operation.index,
            messageId: adopted,
            marker: operation.marker,
            hash: '',
          });
        }
        latest.operations = latest.operations.filter(
          (op) => op.marker !== input.marker,
        );
        latest.config.enabled = false;
        latest.config.generation++;
        latest.state = 'disabled';
        latest.error = latest.operations.length
          ? 'unresolved_operations'
          : null;
        latest.outbox = true;
        delete latest.confirmation;
      }, true);
      return {
        state: 'disabled',
        generation: input.generation + 1,
        resolved: input.marker,
      };
    } finally {
      this.recovering = false;
      this.running = false;
    }
  }

  async snapshot() {
    const state = await this.read();
    return {
      schemaVersion: 1,
      guildId: state.config?.guildId,
      state: state.state,
      generation: state.config?.generation ?? 0,
      lastSuccessAt: state.lastSuccessAt,
      error: state.error,
      pending: state.requests.length,
      pages: state.pages.length,
    };
  }

  private async project(): Promise<void> {
    const state = await this.read();
    if (!state.outbox || !state.config) return;
    const generation = state.config.generation;
    await this.env.REGISTRY_DB.prepare(
      'INSERT INTO registry (guild_id,state,generation,next_due_at,last_success_at,error,updated_at) ' +
        'VALUES (?,?,?,?,?,?,?) ON CONFLICT(guild_id) DO UPDATE SET state=excluded.state,' +
        "generation=excluded.generation,next_due_at=CASE WHEN registry.state='active' AND excluded.state='active' THEN registry.next_due_at ELSE excluded.next_due_at END," +
        'last_success_at=excluded.last_success_at,error=excluded.error,updated_at=excluded.updated_at ' +
        'WHERE registry.generation <= excluded.generation',
    )
      .bind(
        state.config.guildId,
        state.state,
        generation,
        (Math.floor(Date.now() / INTERVAL) + 1) * INTERVAL,
        state.lastSuccessAt,
        state.error,
        Date.now(),
      )
      .run();
    await this.change((latest) => {
      if (
        latest.config?.generation === generation &&
        latest.state === state.state &&
        latest.error === state.error &&
        latest.lastSuccessAt === state.lastSuccessAt
      )
        latest.outbox = false;
    });
  }

  private async request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<RestResult> {
    const broker = this.env.DISCORD_REST.getByName(
      this.env.ENVIRONMENT + ':rest',
    );
    return broker.request({ method, path, body });
  }
  private async get<T>(path: string): Promise<T> {
    const result = await this.request('GET', path);
    if (result.status < 200 || result.status >= 300) throw apiFailure(result);
    return result.data as T;
  }

  private async recover(
    operation: Operation,
    generation: number,
    removing = false,
  ): Promise<void> {
    await this.guard(generation, removing);
    const messages = await this.get<
      Array<{
        id: string;
        channel_id: string;
        webhook_id?: string;
        content: string;
        author: { id: string };
      }>
    >(`/channels/${operation.channelId}/messages?limit=100`);
    const matches = messages.filter(
      (message) =>
        message.channel_id === operation.channelId &&
        !message.webhook_id &&
        message.author?.id === this.env.DISCORD_APPLICATION_ID &&
        message.content?.endsWith('\n' + operation.marker),
    );
    if (matches.length !== 1)
      throw new Failure('uncertain_post_requires_review');
    const match = matches[0]!;
    await this.change((state) => {
      const index = state.operations.findIndex(
        (item) => item.marker === operation.marker,
      );
      if (index < 0) return;
      state.pages.push({
        channelId: operation.channelId,
        index: operation.index,
        messageId: match.id,
        hash: '',
        marker: operation.marker,
      });
      state.operations.splice(index, 1);
    });
  }

  private async deletePage(
    page: Page,
    generation: number,
    removing = false,
  ): Promise<void> {
    await this.guard(generation, removing);
    const message = await this.request(
      'GET',
      `/channels/${page.channelId}/messages/${page.messageId}`,
    );
    if (message.status === 404 && discordCode(message.data) === 10008) {
      await this.change((state) => {
        state.pages = state.pages.filter(
          (item) => item.messageId !== page.messageId,
        );
      });
      return;
    }
    if (message.status < 200 || message.status >= 300)
      throw apiFailure(message);
    if (
      (message.data as { author?: { id?: string } }).author?.id !==
      this.env.DISCORD_APPLICATION_ID
    ) {
      throw new Failure('message_owner_mismatch');
    }
    await this.guard(generation, removing);
    const result = await this.request(
      'DELETE',
      `/channels/${page.channelId}/messages/${page.messageId}`,
    );
    if (
      !(result.status >= 200 && result.status < 300) &&
      !(result.status === 404 && discordCode(result.data) === 10008)
    )
      throw apiFailure(result);
    await this.change((state) => {
      state.pages = state.pages.filter(
        (item) => item.messageId !== page.messageId,
      );
    });
  }

  private async conceal(generation: number): Promise<void> {
    const state = await this.read();
    for (const page of state.pages) {
      await this.guard(generation);
      const result = await this.request(
        'PATCH',
        `/channels/${page.channelId}/messages/${page.messageId}`,
        {
          content: 'チャンネルマップは一時的に利用できません。\n' + page.marker,
          allowed_mentions: { parse: [] },
        },
      );
      if (result.status >= 200 && result.status < 300) {
        await this.change((latest) => {
          const saved = latest.pages.find(
            (item) => item.messageId === page.messageId,
          );
          if (saved) saved.hash = '';
        });
      }
    }
  }

  private async reconcile(work: Work): Promise<void> {
    const config = await this.guard(work.generation);
    let channels: DiscordChannel[];
    let roles: DiscordRole[];
    let member: { roles: string[] };
    try {
      channels = await this.get<DiscordChannel[]>(
        `/guilds/${config.guildId}/channels`,
      );
      roles = await this.get<DiscordRole[]>(`/guilds/${config.guildId}/roles`);
      member = await this.get<{ roles: string[] }>(
        `/guilds/${config.guildId}/members/${this.env.DISCORD_APPLICATION_ID}`,
      );
      if (
        !Array.isArray(channels) ||
        !Array.isArray(roles) ||
        !Array.isArray(member.roles)
      ) {
        throw new Failure('invalid_permission_data');
      }
    } catch (error) {
      try {
        await this.conceal(work.generation);
      } catch {
        /* Original failure remains authoritative. */
      }
      throw error;
    }
    const target = channels.find((channel) => channel.id === config.channelId);
    if (!target || ![0, 5].includes(target.type))
      throw new Failure('invalid_target_channel');
    let permissions: bigint;
    try {
      permissions = permissionsForBot(target, {
        guildId: config.guildId,
        roles,
        botRoleIds: member.roles,
        botId: this.env.DISCORD_APPLICATION_ID,
      });
    } catch {
      await this.conceal(work.generation);
      throw new Failure('invalid_permission_data');
    }
    const required = (1n << 10n) | (1n << 11n) | (1n << 16n);
    if ((permissions & required) !== required)
      throw new Failure('missing_target_permissions');
    if (
      (config.unvalidatedExclusions ?? []).some(
        (id) => !channels.some((channel) => channel.id === id),
      )
    ) {
      throw new Failure('invalid_exclusion_channel');
    }
    await this.change((state) => {
      if (state.config?.generation === work.generation)
        state.config.unvalidatedExclusions = [];
    });
    // Previously validated exclusions may refer to channels deleted since the last update.
    if (
      config.excluded.some(
        (id) => !channels.some((channel) => channel.id === id),
      )
    ) {
      // Deleted excluded channels no longer need to remain in the configuration.
      await this.change((state) => {
        if (state.config?.generation === work.generation)
          state.config.excluded = config.excluded.filter((id) =>
            channels.some((channel) => channel.id === id),
          );
      });
    }
    let rendered: string[];
    try {
      rendered = renderMap({
        guildId: config.guildId,
        channels,
        roles,
        botRoleIds: member.roles,
        botId: this.env.DISCORD_APPLICATION_ID,
        excludeIds: config.excluded,
        targetChannelId: config.channelId,
        maxPages: 20,
      });
    } catch {
      await this.conceal(work.generation);
      throw new Failure('invalid_map_configuration');
    }

    for (const operation of (await this.read()).operations)
      await this.recover(operation, work.generation);
    for (let index = 0; index < rendered.length; index++) {
      await this.guard(work.generation);
      let page = (await this.read()).pages.find(
        (item) => item.channelId === config.channelId && item.index === index,
      );
      const hash = await digest(rendered[index]!);
      if (page) {
        const existing = await this.request(
          'GET',
          `/channels/${page.channelId}/messages/${page.messageId}`,
        );
        if (existing.status === 404 && discordCode(existing.data) === 10008) {
          const deletedId = page.messageId;
          await this.change((state) => {
            state.pages = state.pages.filter(
              (item) => item.messageId !== deletedId,
            );
          });
          page = undefined;
        } else {
          if (existing.status < 200 || existing.status >= 300)
            throw apiFailure(existing);
          const message = existing.data as {
            author?: { id?: string };
            content?: string;
          };
          if (message.author?.id !== this.env.DISCORD_APPLICATION_ID)
            throw new Failure('message_owner_mismatch');
          if (
            page.hash === hash &&
            message.content === rendered[index] + '\n' + page.marker
          )
            continue;
          await this.guard(work.generation);
          const result = await this.request(
            'PATCH',
            `/channels/${page.channelId}/messages/${page.messageId}`,
            {
              content: rendered[index] + '\n' + page.marker,
              allowed_mentions: { parse: [] },
            },
          );
          if (result.status < 200 || result.status >= 300)
            throw apiFailure(result);
          const messageId = page.messageId;
          await this.change((state) => {
            const saved = state.pages.find(
              (item) => item.messageId === messageId,
            );
            if (saved) saved.hash = hash;
          });
          continue;
        }
      }
      const operation: Operation = {
        key: config.channelId + ':' + index,
        channelId: config.channelId,
        index,
        marker: '[channel-map:' + crypto.randomUUID() + ']',
        startedAt: Date.now(),
      };
      await this.guard(work.generation);
      await this.change((state) => {
        state.operations.push(operation);
      });
      await this.guard(work.generation);
      const result = await this.request(
        'POST',
        `/channels/${config.channelId}/messages`,
        {
          content: rendered[index] + '\n' + operation.marker,
          allowed_mentions: { parse: [] },
        },
      );
      if (result.status < 200 || result.status >= 300) {
        if (!result.uncertain && result.status < 500 && result.status > 0) {
          await this.change((state) => {
            state.operations = state.operations.filter(
              (item) => item.marker !== operation.marker,
            );
          });
        }
        throw apiFailure(result);
      }
      const data = result.data as { id?: string };
      if (!data.id) throw new Failure('uncertain_post_requires_review');
      await this.change((state) => {
        state.pages.push({
          channelId: config.channelId,
          index,
          messageId: data.id!,
          hash,
          marker: operation.marker,
        });
        state.operations = state.operations.filter(
          (item) => item.marker !== operation.marker,
        );
      });
    }
    for (const page of (await this.read()).pages) {
      if (page.channelId !== config.channelId || page.index >= rendered.length)
        await this.deletePage(page, work.generation);
    }
    await this.guard(work.generation);
  }

  private async remove(work: Work): Promise<void> {
    await this.guard(work.generation, true);
    for (const operation of (await this.read()).operations)
      await this.recover(operation, work.generation, true);
    for (const page of (await this.read()).pages)
      await this.deletePage(page, work.generation, true);
    await this.change((state) => {
      if (
        state.config?.generation !== work.generation ||
        state.state !== 'removing'
      )
        throw new Superseded();
      state.state = 'removed';
      state.config.excluded = [];
      state.config.channelId = '';
      state.removedAt = Date.now();
      state.outbox = true;
    });
  }

  async alarm(): Promise<void> {
    if (this.running) {
      await this.wake(Date.now() + 1000);
      return;
    }
    this.running = true;
    try {
      await this.change((saved) => {
        const now = Date.now();
        for (const [id, receipt] of Object.entries(saved.receipts)) {
          if (receipt.at < now - DAY) delete saved.receipts[id];
        }
        for (const [id, at] of Object.entries(saved.completed)) {
          if (at < now - 7 * DAY) delete saved.completed[id];
        }
        if (saved.confirmation && saved.confirmation.expires < now)
          delete saved.confirmation;
      });
      let state = await this.read();
      if (
        state.state === 'removed' &&
        state.removedAt &&
        state.removedAt < Date.now() - 7 * DAY &&
        !state.operations.length &&
        state.config
      ) {
        const generation = state.config.generation;
        try {
          await this.env.REGISTRY_DB.prepare(
            "DELETE FROM registry WHERE guild_id=? AND generation=? AND state='removed'",
          )
            .bind(state.config.guildId, generation)
            .run();
          await this.change((latest) => {
            if (
              latest.state === 'removed' &&
              latest.config?.generation === generation
            ) {
              Object.assign(latest, empty());
              delete latest.config;
              delete latest.removedAt;
              delete latest.confirmation;
              delete latest.lastScheduledAt;
            }
          });
        } catch {
          await this.wake(Date.now() + 30_000);
        }
        state = await this.read();
      }
      if (state.outbox) {
        try {
          await this.project();
        } catch {
          await this.wake(Date.now() + 30_000);
        }
      }
      state = await this.read();
      if (this.env.EMERGENCY_STOP === 'true') {
        if (state.config)
          await this.wake(Date.now() + (state.requests.length ? 60_000 : DAY));
        return;
      }
      const work = state.requests[0];
      if (work && work.dueAt > Date.now()) {
        await this.wake(work.dueAt);
        return;
      }
      if (work) {
        try {
          if (state.state === 'removing') await this.remove(work);
          else await this.reconcile(work);
          await this.change((latest) => {
            latest.requests = latest.requests.filter(
              (item) => item.id !== work.id,
            );
            latest.completed[work.id] = Date.now();
            if (latest.config?.generation === work.generation) {
              latest.lastSuccessAt = Date.now();
              latest.error = null;
              latest.outbox = true;
            }
          });
        } catch (error) {
          if (error instanceof Superseded) {
            await this.change((latest) => {
              latest.requests = latest.requests.filter(
                (item) => item.id !== work.id,
              );
            });
          } else {
            const failure =
              error instanceof Failure
                ? error
                : new Failure('internal_error', true);
            await this.change((latest) => {
              const saved = latest.requests.find((item) => item.id === work.id);
              if (!saved || latest.config?.generation !== work.generation)
                return;
              saved.attempt++;
              latest.error = failure.code;
              latest.outbox = true;
              if (
                failure.retryable &&
                saved.attempt < 8 &&
                Date.now() - saved.createdAt < DAY
              ) {
                saved.dueAt = Math.max(
                  Date.now() + 1000,
                  failure.retryAt ??
                    Date.now() +
                      Math.min(3_600_000, 1000 * 2 ** saved.attempt) +
                      Math.random() * 1000,
                );
              } else {
                latest.requests = latest.requests.filter(
                  (item) => item.id !== work.id,
                );
                latest.state = 'error';
              }
            });
          }
        }
      }
      state = await this.read();
      if (state.outbox) {
        try {
          await this.project();
        } catch {
          await this.wake(Date.now() + 30_000);
        }
      }
      state = await this.read();
      if (state.requests.length) await this.wake(state.requests[0]!.dueAt);
      if (state.outbox) await this.wake(Date.now() + 30_000);
      // Maintenance also runs for disabled maps, so receipt retention is bounded.
      if (state.config) await this.wake(Date.now() + DAY);
    } finally {
      this.running = false;
    }
  }
}
