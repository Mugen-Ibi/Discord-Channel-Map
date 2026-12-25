import type { GuildBackup } from './backup';
import {
  permissionsForBot,
  READ_MESSAGE_HISTORY,
  VIEW_CHANNEL,
  type DiscordChannel,
  type DiscordRole,
} from './map';

type Get = (path: string) => Promise<{ status: number; data: unknown }>;
interface Message {
  id: string;
  channel_id: string;
  author?: { id?: string };
  webhook_id?: string;
  content?: string;
}
async function read<T>(get: Get, path: string): Promise<T> {
  const result = await get(path);
  if (result.status === 429) throw new Error('rate_limited');
  if (result.status !== 200 || !result.data)
    throw new Error('discord_read_failed');
  return result.data as T;
}

async function checkChannel(get: Get, guildId: string, id: string) {
  const c = await read<DiscordChannel>(get, '/channels/' + id);
  if (c.guild_id !== guildId || c.id !== id || ![0, 5].includes(c.type))
    throw new Error('channel_guild_mismatch');
  return c;
}

// Discord can return an empty list when READ_MESSAGE_HISTORY is missing.
// Verify effective channel permissions before relying on negative evidence.
export async function recentMessages(
  get: Get,
  guildId: string,
  id: string,
  botId: string,
) {
  const channel = await checkChannel(get, guildId, id);
  const roles = await read<DiscordRole[]>(get, '/guilds/' + guildId + '/roles');
  const member = await read<{ roles: string[] }>(
    get,
    '/guilds/' + guildId + '/members/' + botId,
  );
  const required = VIEW_CHANNEL | READ_MESSAGE_HISTORY;
  try {
    if (
      !Array.isArray(member.roles) ||
      !Array.isArray(roles) ||
      (permissionsForBot(channel, {
        guildId,
        roles,
        botRoleIds: member.roles,
        botId,
      }) &
        required) !==
        required
    )
      throw new Error();
  } catch {
    throw new Error('missing_permissions');
  }
  const recent = await read<Message[]>(
    get,
    '/channels/' + id + '/messages?limit=100',
  );
  if (
    !Array.isArray(recent) ||
    recent.some(
      (m) =>
        !m?.id ||
        m.channel_id !== id ||
        !m.author?.id ||
        (m.author.id === botId && typeof m.content !== 'string'),
    )
  )
    throw new Error('discord_read_failed');
  return recent;
}
function authored(m: Message, botId: string, channelId: string) {
  return m?.author?.id === botId && !m.webhook_id && m.channel_id === channelId;
}
function legacyMap(text: string) {
  return (
    text === '🗺️ チャンネルマップを準備中です。' ||
    text.startsWith('🗺️ **チャンネルマップ**\n')
  );
}

// Restore never performs a Discord write. A deleted page or a POST interrupted
// during capture must be reconciled before it can be recreated.
export async function verifyRestore(
  copy: GuildBackup,
  botId: string,
  get: Get,
): Promise<GuildBackup> {
  const { guildId, channelId } = copy.config;
  const channels = new Set([
    channelId,
    ...copy.pages.map((p) => p.channelId),
    ...copy.operations.map((p) => p.channelId),
  ]);
  const pages: GuildBackup['pages'] = [];
  const operations: GuildBackup['operations'] = [];
  for (const id of channels) {
    const path = '/channels/' + id + '/messages';
    const recent = await recentMessages(get, guildId, id, botId);
    const own = recent.filter((m) => authored(m, botId, id));
    const refs = [...copy.pages, ...copy.operations].filter(
      (p) => p.channelId === id,
    );
    for (const m of own) {
      const marker = m.content?.match(
        /\n(\[channel-map:[a-f0-9-]{36}\])$/,
      )?.[1];
      if (marker && !refs.some((p) => p.marker === marker))
        throw new Error('newer_recovery_evidence');
    }
    for (const p of refs) {
      const matches = own.filter((m) => m.content?.endsWith('\n' + p.marker));
      if (matches.length > 1) throw new Error('ambiguous_marker');
      if ('messageId' in p) {
        let m = own.find((m) => m.id === p.messageId);
        if (!m) {
          const result = await get(path + '/' + p.messageId);
          if (result.status === 200 && result.data) m = result.data as Message;
          else if (
            result.status !== 404 ||
            (result.data as { code?: number } | null)?.code !== 10008
          )
            throw new Error('discord_read_failed');
        }
        if (m) {
          if (
            !authored(m, botId, id) ||
            m.id !== p.messageId ||
            !(
              m.content?.endsWith('\n' + p.marker) ||
              (p.hash === '' && legacyMap(m.content ?? ''))
            ) ||
            (matches.length && matches[0].id !== p.messageId)
          )
            throw new Error('message_verification_failed');
          pages.push({ ...p, hash: '' });
          continue;
        }
      }
      if (matches.length) {
        pages.push({
          channelId: id,
          index: p.index,
          messageId: matches[0].id,
          hash: '',
          marker: p.marker,
        });
      } else {
        operations.push({
          key: id + ':' + p.index,
          channelId: id,
          index: p.index,
          marker: p.marker,
          startedAt: 'startedAt' in p ? p.startedAt : Date.now(),
        });
      }
    }
  }
  return { ...copy, pages, operations };
}

export async function verifyLegacy(
  guildId: string,
  channelId: string,
  messageId: string,
  botId: string,
  get: Get,
): Promise<GuildBackup> {
  if (![guildId, channelId, messageId].every((id) => /^\d{17,20}$/.test(id)))
    throw new Error('invalid_id');
  await checkChannel(get, guildId, channelId);
  const m = await read<Message>(
    get,
    '/channels/' + channelId + '/messages/' + messageId,
  );
  if (
    !authored(m, botId, channelId) ||
    m.id !== messageId ||
    !legacyMap(m.content ?? '')
  )
    throw new Error('message_verification_failed');
  return {
    schemaVersion: 1,
    state: 'disabled',
    lastSuccessAt: null,
    config: { guildId, channelId, enabled: false, generation: 0, excluded: [] },
    operations: [],
    pages: [
      {
        channelId,
        index: 0,
        messageId,
        hash: '',
        marker: '[channel-map:' + crypto.randomUUID() + ']',
      },
    ],
  };
}
