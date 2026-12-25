import { env, evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  routeKey,
  DiscordRest,
  type DiscordRequest,
  type DiscordResult,
} from '../src/discord';
import type { Env } from '../src/types';
const bindings = env as unknown as Env;
const broker = () =>
  bindings.DISCORD_REST.get(
    bindings.DISCORD_REST.newUniqueId(),
  ) as unknown as DurableObjectStub & {
    request(input: DiscordRequest): Promise<DiscordResult>;
  };
beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('Unmocked network disabled'),
  );
});
afterEach(() => vi.restoreAllMocks());
describe('Discord REST broker', () => {
  it('allows verification reads but blocks all Bot writes during a restore', async () => {
    const stub = bindings.DISCORD_REST.get(bindings.DISCORD_REST.newUniqueId());
    await runInDurableObject(stub, async (_, ctx) => {
      const paused = new DiscordRest(ctx, {
        ...bindings,
        EMERGENCY_STOP: 'true',
      });
      for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
        const path =
          '/channels/100/messages' + (method === 'POST' ? '' : '/200');
        expect((await paused.request({ method, path })).status).toBe(503);
      }
      expect(fetch).not.toHaveBeenCalled();
      vi.mocked(fetch).mockResolvedValueOnce(Response.json([]));
      expect(
        (
          await paused.request({
            method: 'GET',
            path: '/channels/100/messages?limit=100',
          })
        ).status,
      ).toBe(200);
      expect(fetch).toHaveBeenCalledTimes(1);
      await ctx.storage.deleteAlarm();
    });
  });
  it('rejects arbitrary URLs without a network request', async () => {
    const result = await broker().request({
      method: 'GET',
      path: 'https://evil.example/',
    });
    expect(result.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('normalizes IDs while retaining major resource separately', () => {
    expect(
      routeKey({ method: 'GET', path: '/channels/100/messages/200' }),
    ).toEqual({ route: 'GET:/channels/:major/messages/:id', major: '100' });
  });
  it('persists a global cooldown across eviction', async () => {
    vi.mocked(fetch).mockImplementationOnce(async () =>
      Response.json({ retry_after: 120, global: true }, { status: 429 }),
    );
    const stub = broker();
    const first = await stub.request({
      method: 'GET',
      path: '/guilds/100/channels',
    });
    expect(first.status).toBe(429);
    expect(first.retryAt).toBeGreaterThan(Date.now() + 100_000);
    await evictDurableObject(stub);
    const second = await stub.request({
      method: 'GET',
      path: '/guilds/100/roles',
    });
    expect(second.status).toBe(429);
    expect(second.data).toEqual({ code: 'local_cooldown' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('isolates route cooldown by major resource', async () => {
    vi.mocked(fetch)
      .mockImplementationOnce(async () =>
        Response.json([], {
          headers: {
            'X-RateLimit-Bucket': 'messages',
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset-After': '120',
          },
        }),
      )
      .mockImplementationOnce(async () => Response.json([]));
    const stub = broker();
    expect(
      (await stub.request({ method: 'GET', path: '/channels/100/messages' }))
        .status,
    ).toBe(200);
    expect(
      (await stub.request({ method: 'GET', path: '/channels/100/messages' }))
        .status,
    ).toBe(429);
    expect(
      (await stub.request({ method: 'GET', path: '/channels/200/messages' }))
        .status,
    ).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('latches authentication failure even with malformed response', async () => {
    vi.mocked(fetch).mockImplementationOnce(
      async () => new Response('bad gateway', { status: 401 }),
    );
    const stub = broker();
    await stub.request({ method: 'GET', path: '/users/@me' });
    await evictDurableObject(stub);
    expect(
      (await stub.request({ method: 'GET', path: '/users/@me' })).data,
    ).toEqual({ code: 'authentication_stopped' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('marks POST server failures uncertain instead of retrying', async () => {
    vi.mocked(fetch).mockImplementationOnce(async () =>
      Response.json({ error: 'upstream' }, { status: 502 }),
    );
    const result = await broker().request({
      method: 'POST',
      path: '/channels/100/messages',
      body: { content: 'map', allowed_mentions: { parse: [] } },
    });
    expect(result.uncertain).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('marks network failures uncertain only for POST', async () => {
    const stub = broker();
    expect(
      (
        await stub.request({
          method: 'POST',
          path: '/channels/100/messages',
          body: { content: 'map' },
        })
      ).uncertain,
    ).toBe(true);
    expect(
      (await stub.request({ method: 'GET', path: '/channels/100/messages' }))
        .uncertain,
    ).toBe(false);
  });
  it('marks invalid successful POST responses uncertain', async () => {
    vi.mocked(fetch).mockImplementationOnce(
      async () => new Response('not JSON', { status: 200 }),
    );
    const result = await broker().request({
      method: 'POST',
      path: '/channels/100/messages',
      body: { content: 'map' },
    });
    expect(result.status).toBe(502);
    expect(result.uncertain).toBe(true);
  });
});
