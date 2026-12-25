export interface DiscordOverwrite {
  id: string;
  type: number;
  allow: string;
  deny: string;
}
export interface DiscordChannel {
  id: string;
  guild_id?: string;
  name?: string;
  type: number;
  position?: number;
  parent_id?: string | null;
  permission_overwrites?: DiscordOverwrite[];
}
export interface DiscordRole {
  id: string;
  permissions: string;
}
export interface PermissionContext {
  guildId: string;
  roles: DiscordRole[];
  botRoleIds: string[];
  botId: string;
}
export interface MapInput extends PermissionContext {
  channels: DiscordChannel[];
  excludeIds: string[];
  targetChannelId: string;
  maxPages?: number;
}
export const VIEW_CHANNEL = 1024n;
export const SEND_MESSAGES = 2048n;
export const READ_MESSAGE_HISTORY = 65536n;
const ADMINISTRATOR = 8n;
const SUPPORTED = new Set([0, 2, 5, 13, 15, 16]);
const PAGE_LIMIT = 1880;
function bits(value: string): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value))
    throw new Error('Invalid permission data');
  return BigInt(value);
}
function everyone(context: PermissionContext): bigint {
  const role = context.roles.find((r) => r.id === context.guildId);
  if (!role) throw new Error('Missing everyone role');
  return bits(role.permissions);
}
function overwrites(channel: DiscordChannel): DiscordOverwrite[] {
  if (!Array.isArray(channel.permission_overwrites))
    throw new Error('Missing channel permissions');
  for (const o of channel.permission_overwrites) {
    if (![0, 1].includes(o.type) || !/^\d+$/.test(o.id))
      throw new Error('Invalid overwrite');
    bits(o.allow);
    bits(o.deny);
  }
  return channel.permission_overwrites;
}
function apply(base: bigint, overwrite?: DiscordOverwrite): bigint {
  return overwrite
    ? (base & ~bits(overwrite.deny)) | bits(overwrite.allow)
    : base;
}
export function permissionsForBot(
  channel: DiscordChannel,
  context: PermissionContext,
): bigint {
  let result = everyone(context);
  for (const id of context.botRoleIds) {
    const role = context.roles.find((r) => r.id === id);
    if (!role) throw new Error('Missing bot role');
    result |= bits(role.permissions);
  }
  if ((result & ADMINISTRATOR) !== 0n) return ~0n;
  const list = overwrites(channel);
  result = apply(
    result,
    list.find((o) => o.type === 0 && o.id === context.guildId),
  );
  let allow = 0n;
  let deny = 0n;
  for (const o of list.filter(
    (o) => o.type === 0 && context.botRoleIds.includes(o.id),
  )) {
    allow |= bits(o.allow);
    deny |= bits(o.deny);
  }
  result = (result & ~deny) | allow;
  return apply(
    result,
    list.find((o) => o.type === 1 && o.id === context.botId),
  );
}
function visible(channel: DiscordChannel, context: PermissionContext): boolean {
  try {
    const list = overwrites(channel);
    const publicBits = apply(
      everyone(context),
      list.find((o) => o.type === 0 && o.id === context.guildId),
    );
    if ((publicBits & VIEW_CHANNEL) === 0n) return false;
    if (
      list.some(
        (o) => o.id !== context.guildId && (bits(o.deny) & VIEW_CHANNEL) !== 0n,
      )
    )
      return false;
    return (permissionsForBot(channel, context) & VIEW_CHANNEL) !== 0n;
  } catch {
    return false;
  }
}
function escapeName(name: string): string {
  return name
    .replace(/[\r\n\u2028\u2029]/g, ' ')
    .replace(/@/g, '@\u200b')
    .replace(/[\\\x60*_{}\[\]()<>#+.!|~\-]/g, '\\$&');
}
function compare(a: DiscordChannel, b: DiscordChannel): number {
  const position = (a.position ?? 0) - (b.position ?? 0);
  if (position) return position;
  return BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0;
}
function channelCompare(a: DiscordChannel, b: DiscordChannel): number {
  const voice = (c: DiscordChannel) => ([2, 13].includes(c.type) ? 1 : 0);
  return voice(a) - voice(b) || compare(a, b);
}
export function renderMap(input: MapInput): string[] {
  everyone(input);
  if (!input.channels.every((c) => /^\d+$/.test(c.id)))
    throw new Error('Invalid channel ID');
  const excluded = new Set([...input.excludeIds, input.targetChannelId]);
  const categories = input.channels.filter((c) => c.type === 4).sort(compare);
  const categoryById = new Map(categories.map((c) => [c.id, c]));
  const candidates = input.channels.filter(
    (c) =>
      SUPPORTED.has(c.type) &&
      !excluded.has(c.id) &&
      (!c.guild_id || c.guild_id === input.guildId) &&
      (!c.parent_id ||
        (!excluded.has(c.parent_id) && categoryById.has(c.parent_id))) &&
      visible(c, input),
  );
  const groups: { name: string; channels: DiscordChannel[] }[] = [
    { name: 'カテゴリなし', channels: candidates.filter((c) => !c.parent_id) },
    ...categories
      .filter((c) => !excluded.has(c.id) && visible(c, input))
      .map((category) => ({
        name: category.name ?? 'カテゴリ',
        channels: candidates.filter((c) => c.parent_id === category.id),
      })),
  ].filter((g) => g.channels.length > 0);
  const pages: string[] = [];
  let current = '**チャンネルマップ**';
  const flush = () => {
    pages.push(current);
    current = '**チャンネルマップ（続き）**';
  };
  for (const group of groups) {
    const heading = '\n\n**' + escapeName(group.name) + '**';
    if (heading.length > PAGE_LIMIT - 200)
      throw new Error('Category name exceeds page limit');
    let first = true;
    for (const channel of group.channels.sort(channelCompare)) {
      const kind = (
        { 0: '📝', 2: '🔊', 5: '📢', 13: '🎙', 15: '💬', 16: '🖼️' } as Record<
          number,
          string
        >
      )[channel.type];
      const line =
        '\n' +
        kind +
        ' [' +
        escapeName(channel.name ?? channel.id) +
        '](https://discord.com/channels/' +
        input.guildId +
        '/' +
        channel.id +
        ')';
      if (line.length + heading.length + 30 > PAGE_LIMIT)
        throw new Error('Channel name exceeds page limit');
      if (
        current.length + (first ? heading.length : 0) + line.length >
        PAGE_LIMIT
      ) {
        flush();
        first = true;
      }
      if (first) {
        current += heading;
        first = false;
      }
      current += line;
    }
  }
  if (!groups.length) current += '\n掲載できるチャンネルはありません。';
  pages.push(current);
  if (pages.length > (input.maxPages ?? 20))
    throw new Error('Map exceeds page count limit');
  return pages;
}
