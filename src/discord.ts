import { DurableObject } from 'cloudflare:workers';
import type { Env } from './types';
export interface DiscordRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
}
export interface DiscordResult {
  status: number;
  data: unknown;
  retryAt?: number;
  uncertain?: boolean;
}
interface RateState {
  routes: Record<string, string>;
  globalUntil: number;
  stoppedTokenHash?: string;
}
const INITIAL: RateState = { routes: {}, globalUntil: 0 };
export function routeKey(request: DiscordRequest): {
  route: string;
  major: string;
} {
  const path = request.path.split('?')[0]!;
  const parts = path.split('/');
  const major = ['guilds', 'channels'].includes(parts[1] ?? '')
    ? (parts[2] ?? '')
    : 'self';
  const normalized = path
    .replace(
      /^\/(guilds|channels)\/\d+/,
      (_match, resource: string) => '/' + resource + '/:major',
    )
    .replace(/\/messages\/\d+$/, '/messages/:id')
    .replace(/\/members\/\d+$/, '/members/:id');
  return { route: request.method + ':' + normalized, major };
}
function validRequest(request: DiscordRequest, applicationId: string): boolean {
  const { method, path } = request;
  if (path === '/users/@me') return method === 'GET';
  if (/^\/guilds\/\d+\/(channels|roles)$/.test(path)) return method === 'GET';
  const member = path.match(/^\/guilds\/\d+\/members\/(\d+)$/);
  if (member) return method === 'GET' && member[1] === applicationId;
  if (/^\/channels\/\d+$/.test(path)) return method === 'GET';
  if (
    /^\/channels\/\d+\/messages(?:\?limit=(?:[1-9]|[1-9]\d|100)(?:&before=\d+)?)?$/.test(
      path,
    )
  ) {
    return method === 'GET' || (method === 'POST' && !path.includes('?'));
  }
  return (
    /^\/channels\/\d+\/messages\/\d+$/.test(path) &&
    ['GET', 'PATCH', 'DELETE'].includes(method)
  );
}
function seconds(value: unknown): number {
  const number =
    typeof value === 'number' || typeof value === 'string'
      ? Number(value)
      : NaN;
  return Number.isFinite(number) && number >= 0 ? number : 1;
}
export class DiscordRest extends DurableObject<Env> {
  private tail: Promise<unknown> = Promise.resolve();
  request(request: DiscordRequest): Promise<DiscordResult> {
    const operation = this.tail.then(() => this.perform(request));
    this.tail = operation.catch(() => undefined);
    return operation;
  }
  alarm(): Promise<void> {
    const operation = this.tail.then(() => this.cleanup());
    this.tail = operation.catch(() => undefined);
    return operation;
  }
  private async cleanup(): Promise<void> {
    const cursor = await this.ctx.storage.get<string>('cleanupCursor');
    const entries = await this.ctx.storage.list<number>({
      prefix: 'cooldown:',
      limit: 128,
      ...(cursor ? { startAfter: cursor } : {}),
    });
    const expired = [...entries]
      .filter(([, until]) => until <= Date.now())
      .map(([key]) => key);
    if (expired.length) await this.ctx.storage.delete(expired);
    if (entries.size === 128) {
      await this.ctx.storage.put('cleanupCursor', [...entries.keys()].at(-1)!);
      await this.ctx.storage.setAlarm(Date.now() + 1000);
    } else {
      await this.ctx.storage.delete('cleanupCursor');
      await this.ctx.storage.setAlarm(Date.now() + 86_400_000);
    }
  }
  private async perform(request: DiscordRequest): Promise<DiscordResult> {
    if (!validRequest(request, this.env.DISCORD_APPLICATION_ID))
      return { status: 400, data: { code: 'unsupported_route' } };
    // Maintenance still needs read-only verification of channels and map IDs.
    if (this.env.EMERGENCY_STOP === 'true' && request.method !== 'GET')
      return {
        status: 503,
        data: { code: 'emergency_stop' },
        retryAt: Date.now() + 300_000,
      };
    const hash = [
      ...new Uint8Array(
        await crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(this.env.DISCORD_BOT_TOKEN),
        ),
      ),
    ]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const state =
      (await this.ctx.storage.get<RateState>('rate')) ??
      structuredClone(INITIAL);
    if (state.stoppedTokenHash === hash)
      return { status: 401, data: { code: 'authentication_stopped' } };
    if (state.stoppedTokenHash) delete state.stoppedTokenHash;
    const { route, major } = routeKey(request);
    const bucket = state.routes[route]
      ? state.routes[route] + ':' + major
      : route + ':' + major;
    const now = Date.now();
    const bucketUntil =
      (await this.ctx.storage.get<number>('cooldown:' + bucket)) ?? 0;
    const retryAt = Math.max(state.globalUntil, bucketUntil);
    if (retryAt > now)
      return {
        status: 429,
        data: { code: 'local_cooldown' },
        retryAt,
        uncertain: false,
      };
    let response: Response;
    try {
      response = await fetch('https://discord.com/api/v10' + request.path, {
        method: request.method,
        headers: {
          Authorization: 'Bot ' + this.env.DISCORD_BOT_TOKEN,
          'Content-Type': 'application/json',
          'User-Agent': 'DiscordBot (https://github.com, 0.1.0)',
        },
        ...(request.body === undefined
          ? {}
          : { body: JSON.stringify(request.body) }),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
    } catch {
      return {
        status: 503,
        data: { code: 'network_failure' },
        uncertain: request.method === 'POST',
      };
    }
    let data: any = null;
    let invalidJson = false;
    try {
      if (response.status !== 204) data = await response.json();
    } catch {
      invalidJson = true;
      data = { code: 'invalid_response' };
    }
    const bucketHeader = response.headers.get('X-RateLimit-Bucket');
    if (bucketHeader) state.routes[route] = bucketHeader;
    const actualBucket = bucketHeader ? bucketHeader + ':' + major : bucket;
    const resetAfter = seconds(response.headers.get('X-RateLimit-Reset-After'));
    if (response.headers.get('X-RateLimit-Remaining') === '0')
      await this.ctx.storage.put(
        'cooldown:' + actualBucket,
        Date.now() + Math.ceil(resetAfter * 1000) + 100,
      );
    let next: number | undefined;
    if (response.status === 429) {
      next =
        Date.now() +
        Math.ceil(
          seconds(data?.retry_after ?? response.headers.get('Retry-After')) *
            1000,
        ) +
        100;
      if (
        data?.global === true ||
        response.headers.get('X-RateLimit-Global') === 'true'
      )
        state.globalUntil = next;
      else await this.ctx.storage.put('cooldown:' + actualBucket, next);
    }
    if (response.status === 401) state.stoppedTokenHash = hash;
    // Routes contain no guild, channel, or message IDs; cooldowns are separate small storage values.

    await this.ctx.storage.put('rate', state);
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(Date.now() + 86_400_000);
    return {
      status: invalidJson && response.ok ? 502 : response.status,
      data,
      ...(next ? { retryAt: next } : {}),
      ...(request.method === 'POST' &&
      (response.status >= 500 || (invalidJson && response.ok))
        ? { uncertain: true }
        : {}),
    };
  }
}
