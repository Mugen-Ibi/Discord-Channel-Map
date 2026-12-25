import { it, expect, vi } from 'vitest';
import { verifyRestore, verifyLegacy } from '../src/restore';
import type { GuildBackup } from '../src/backup';
const guildId = '100000000000000001',
  channelId = '200000000000000001',
  messageId = '300000000000000001',
  botId = '400000000000000001';
const marker = '[channel-map:' + crypto.randomUUID() + ']';
const channel = {
  guild_id: guildId,
  id: channelId,
  type: 0,
  permission_overwrites: [],
};
const message = {
  author: { id: botId },
  channel_id: channelId,
  id: messageId,
  content: 'old map\n' + marker,
};
const copy: GuildBackup = {
  schemaVersion: 1,
  config: { guildId, channelId, enabled: true, excluded: [], generation: 3 },
  pages: [{ channelId, messageId, hash: '', index: 0, marker }],
  operations: [],
  state: 'active',
  lastSuccessAt: null,
};
function responses(...data: unknown[]) {
  return vi.fn(async (path: string) => ({
    status: 200,
    data: path.endsWith('/roles')
      ? [{ id: guildId, permissions: '66560' }]
      : path.includes('/members/')
        ? { roles: [] }
        : data.shift(),
  }));
}
it('reuses the old MVP ID only for its own channel-map messages', async () => {
  const content = '🗺️ **チャンネルマップ**\n\n## 📁 Category';
  const result = await verifyLegacy(
    guildId,
    channelId,
    messageId,
    botId,
    responses(channel, { ...message, content }),
  );
  expect(result.pages[0].messageId).toBe(messageId);
  expect(result.config.enabled).toBe(false);
  for (const invalid of [
    { ...message, content, webhook_id: 'bad' },
    { ...message, content, author: { id: 'other' } },
    { ...message, content: 'unrelated' },
  ]) {
    await expect(
      verifyLegacy(
        guildId,
        channelId,
        messageId,
        botId,
        responses(channel, invalid),
      ),
    ).rejects.toThrow('message_verification_failed');
  }
});
it('refuses unrelated or newer map posts, duplicate markers and cross-guild channel references', async () => {
  await expect(
    verifyRestore(copy, botId, responses({ ...channel, guild_id: 'other' })),
  ).rejects.toThrow('channel_guild_mismatch');
  await expect(
    verifyRestore(
      copy,
      botId,
      responses(channel, [message, { ...message, id: '2' }]),
    ),
  ).rejects.toThrow('ambiguous_marker');
  await expect(
    verifyRestore(
      copy,
      botId,
      responses(channel, [
        {
          ...message,
          content: 'map\n[channel-map:' + crypto.randomUUID() + ']',
        },
      ]),
    ),
  ).rejects.toThrow('newer_recovery_evidence');
  await expect(
    verifyRestore(
      copy,
      botId,
      responses(channel, [{ ...message, content: 'unrelated' }]),
    ),
  ).rejects.toThrow('message_verification_failed');
});
it('checks older IDs individually and marks a missing page unresolved instead of recreating it', async () => {
  const read = responses(channel, [], message);
  const found = await verifyRestore(copy, botId, read);
  expect(found.pages).toHaveLength(1);
  expect(read).toHaveBeenLastCalledWith(
    '/channels/' + channelId + '/messages/' + messageId,
  );
  const absent = responses(channel, []);
  const missing = await verifyRestore(copy, botId, async (path) =>
    path.endsWith(messageId)
      ? { status: 404, data: { code: 10008 } }
      : absent(path),
  );
  expect(missing.pages).toHaveLength(0);
  expect(missing.operations[0].marker).toBe(marker);
  const recovered = await verifyRestore(
    missing,
    botId,
    responses(channel, [message]),
  );
  expect(recovered.pages[0].messageId).toBe(messageId);
  expect(recovered.operations).toHaveLength(0);
});
it('rejects denied history, malformed messages and empty successful lookups', async () => {
  const denied = {
    ...channel,
    permission_overwrites: [{ id: botId, type: 1, allow: '0', deny: '65536' }],
  };
  await expect(
    verifyRestore(copy, botId, responses(denied, [])),
  ).rejects.toThrow('missing_permissions');
  await expect(
    verifyRestore(copy, botId, responses(channel, [{}])),
  ).rejects.toThrow('discord_read_failed');
  await expect(
    verifyRestore(copy, botId, responses(channel, [], null)),
  ).rejects.toThrow('discord_read_failed');
});
