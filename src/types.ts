import type { GuildMap } from './guild';
import type { DiscordRest } from './discord';
export interface Env {
  ENVIRONMENT: string;
  DISCORD_APPLICATION_ID: string;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_BOT_TOKEN: string;
  ALLOWED_GUILD_IDS: string;
  EMERGENCY_STOP: string;
  BACKUPS?: R2Bucket;
  BACKUP_KEY?: string;
  ALERT_WEBHOOK_URL?: string;
  GUILD_MAPS: DurableObjectNamespace<GuildMap>;
  DISCORD_REST: DurableObjectNamespace<DiscordRest>;
  REGISTRY_DB: D1Database;
  MAP_UPDATES: Queue<Job>;
}
export interface Job {
  guildId: string;
  id: string;
  scheduledAt: number;
}
export interface Command {
  id: string;
  guildId: string;
  userId: string;
  action:
    | 'setup'
    | 'refresh'
    | 'status'
    | 'exclude-add'
    | 'exclude-remove'
    | 'disable'
    | 'remove'
    | 'confirm-remove';
  channelId?: string;
  confirmation?: string;
}
export function guildStub(env: Env, id: string) {
  return env.GUILD_MAPS.get(
    env.GUILD_MAPS.idFromName(env.ENVIRONMENT + ':' + id),
  );
}
export function allowedGuilds(env: Env): string[] {
  const ids = env.ALLOWED_GUILD_IDS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length > 10 || ids.some((id) => !/^\d{17,20}$/.test(id)))
    throw new Error('Invalid guild allowlist');
  return [...new Set(ids)];
}
