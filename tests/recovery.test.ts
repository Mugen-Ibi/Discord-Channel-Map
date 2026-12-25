import { env, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import type { Env } from '../src/types';
const bindings = env as unknown as Env;
const guildId = '100000000000000001',
  channelId = '200000000000000001',
  marker = '[channel-map:recovery]';
const channel = {
  guild_id: guildId,
  id: channelId,
  type: 0,
  permission_overwrites: [],
};
function history(path: string, messages: unknown[], permissions = '66560') {
  if (path.endsWith('/roles')) return [{ id: guildId, permissions }];
  if (path.includes('/members/')) return { roles: [] };
  if (path.includes('/messages?')) return messages;
  return channel;
}
async function fixture() {
  const stub = bindings.GUILD_MAPS.get(bindings.GUILD_MAPS.newUniqueId());
  await stub.accept({
    id: crypto.randomUUID(),
    guildId,
    userId: '300000000000000001',
    action: 'setup',
    channelId,
  });
  await runInDurableObject(stub, async (_, ctx) => {
    await ctx.storage.deleteAlarm();
    const s = await ctx.storage.get<Record<string, unknown>>('guild-state');
    await ctx.storage.put('guild-state', {
      ...s,
      state: 'error',
      requests: [],
      operations: [
        {
          key: channelId + ':0',
          channelId,
          index: 0,
          marker,
          startedAt: Date.now(),
        },
      ],
    });
  });
  return stub;
}
describe('manual recovery', () => {
  it('adopts only verified Bot posts and stays disabled', async () => {
    const stub = await fixture();
    await runInDurableObject(stub, async (instance) => {
      Object.defineProperty(instance, 'request', {
        value: async (_m: string, path: string) => ({
          status: 200,
          data: path.includes('/messages/')
            ? {
                id: '400000000000000001',
                channel_id: channelId,
                author: { id: bindings.DISCORD_APPLICATION_ID },
                content: 'map\n' + marker,
              }
            : channel,
        }),
      });
      await instance.resolve({
        guildId,
        generation: 1,
        marker,
        messageId: '400000000000000001',
      });
      expect(await instance.snapshot()).toMatchObject({
        state: 'disabled',
        pages: 1,
        generation: 2,
      });
      expect((await instance.review(guildId)).operations).toHaveLength(0);
    });
  });
  it('rejects wrong authors without dropping recovery state', async () => {
    const stub = await fixture();
    await runInDurableObject(stub, async (instance) => {
      Object.defineProperty(instance, 'request', {
        value: async (_m: string, path: string) => ({
          status: 200,
          data: path.includes('/messages/')
            ? {
                id: '400000000000000001',
                author: { id: 'other' },
                content: 'map\n' + marker,
              }
            : channel,
        }),
      });
      await expect(
        instance.resolve({
          guildId,
          generation: 1,
          marker,
          messageId: '400000000000000001',
        }),
      ).rejects.toThrow('message_verification_failed');
      expect((await instance.review(guildId)).operations).toHaveLength(1);
    });
  });
  it('requires explicit absence and refuses a matching recent message', async () => {
    const stub = await fixture();
    await runInDurableObject(stub, async (instance) => {
      Object.defineProperty(instance, 'request', {
        value: async (_m: string, path: string) => ({
          status: 200,
          data: history(path, [
            {
              id: '400000000000000001',
              channel_id: channelId,
              author: { id: bindings.DISCORD_APPLICATION_ID },
              content: 'map\n' + marker,
            },
          ]),
        }),
      });
      await expect(
        instance.resolve({ guildId, generation: 1, marker }),
      ).rejects.toThrow('choose_one_resolution');
      await expect(
        instance.resolve({
          guildId,
          generation: 1,
          marker,
          confirmAbsent: true,
        }),
      ).rejects.toThrow('matching_message_exists');
    });
  });
  it('does not accept empty history without permission and permits a verified absence', async () => {
    const stub = await fixture();
    await runInDurableObject(stub, async (instance, ctx) => {
      let permissions = '1024';
      Object.defineProperty(instance, 'request', {
        value: async (_method: string, path: string) => ({
          status: 200,
          data: history(path, [], permissions),
        }),
      });
      const input = { guildId, generation: 1, marker, confirmAbsent: true };
      await expect(instance.resolve(input)).rejects.toThrow(
        'missing_permissions',
      );
      expect((await instance.review(guildId)).operations).toHaveLength(1);
      permissions = '66560';
      expect(await instance.resolve(input)).toMatchObject({
        generation: 2,
        state: 'disabled',
      });
      expect((await instance.review(guildId)).operations).toHaveLength(0);
      await ctx.storage.deleteAlarm();
    });
  });
  it('rejects stale generation before any external request', async () => {
    const stub = await fixture();
    await runInDurableObject(stub, async (instance) => {
      await expect(
        instance.resolve({
          guildId,
          generation: 0,
          marker,
          confirmAbsent: true,
        }),
      ).rejects.toThrow('recovery_precondition_failed');
    });
  });
});
