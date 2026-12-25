import type { Env } from './types';
import { allowedGuilds, guildStub } from './types';
export interface GuildBackup {
  schemaVersion: 1;
  config: {
    guildId: string;
    channelId: string;
    excluded: string[];
    generation: number;
    enabled: boolean;
    unvalidatedExclusions?: string[];
  };
  pages: Array<{
    channelId: string;
    index: number;
    messageId: string;
    hash: string;
    marker: string;
  }>;
  operations: Array<{
    key: string;
    channelId: string;
    index: number;
    marker: string;
    startedAt: number;
  }>;
  lastSuccessAt: number | null;
  state: string;
}
type BackupEnv = Env;
export interface Backup {
  schemaVersion: 1;
  environment: string;
  applicationId: string;
  createdAt: number;
  guilds: GuildBackup[];
  registry: unknown[];
}
const id = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{17,20}$/.test(v);
const integer = (v: unknown): v is number =>
  Number.isSafeInteger(v) && Number(v) >= 0;
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) =>
  Object.keys(v).every((k) => allowed.includes(k));
const ids = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= 1000 && v.every(id);
export function validateGuildBackup(input: unknown): GuildBackup {
  const fail = () => {
    throw new Error('Invalid guild backup');
  };
  if (
    !object(input) ||
    !keys(input, [
      'schemaVersion',
      'config',
      'pages',
      'operations',
      'lastSuccessAt',
      'state',
    ]) ||
    input.schemaVersion !== 1
  )
    return fail();
  const c = input.config;
  if (
    !object(c) ||
    !keys(c, [
      'guildId',
      'channelId',
      'excluded',
      'generation',
      'enabled',
      'unvalidatedExclusions',
    ]) ||
    !id(c.guildId) ||
    !id(c.channelId) ||
    !ids(c.excluded) ||
    !integer(c.generation) ||
    typeof c.enabled !== 'boolean' ||
    (c.unvalidatedExclusions !== undefined && !ids(c.unvalidatedExclusions))
  )
    return fail();
  if (
    typeof input.state !== 'string' ||
    !['pending', 'active', 'disabled', 'removing', 'error'].includes(
      input.state,
    ) ||
    !(input.lastSuccessAt === null || integer(input.lastSuccessAt))
  )
    return fail();
  if (
    !Array.isArray(input.pages) ||
    input.pages.length > 100 ||
    !Array.isArray(input.operations) ||
    input.operations.length > 100
  )
    return fail();
  for (const p of input.pages)
    if (
      !object(p) ||
      !keys(p, ['channelId', 'index', 'messageId', 'hash', 'marker']) ||
      !id(p.channelId) ||
      !id(p.messageId) ||
      !integer(p.index) ||
      p.index >= 20 ||
      typeof p.hash !== 'string' ||
      !/^([a-f0-9]{64})?$/.test(p.hash) ||
      typeof p.marker !== 'string' ||
      !/^\[channel-map:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\]$/.test(
        p.marker,
      )
    )
      return fail();
  for (const p of input.operations)
    if (
      !object(p) ||
      !keys(p, ['key', 'channelId', 'index', 'marker', 'startedAt']) ||
      !id(p.channelId) ||
      !integer(p.index) ||
      p.index >= 20 ||
      p.key !== p.channelId + ':' + p.index ||
      !integer(p.startedAt) ||
      typeof p.marker !== 'string' ||
      !/^\[channel-map:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\]$/.test(
        p.marker,
      )
    )
      return fail();
  if (
    new Set(input.pages.map((p) => p.messageId)).size !== input.pages.length ||
    new Set(input.operations.map((p) => p.marker)).size !==
      input.operations.length
  )
    return fail();
  const entries = [...input.pages, ...input.operations];
  if (
    new Set(entries.map((p) => p.marker)).size !== entries.length ||
    new Set(entries.map((p) => p.channelId + ':' + p.index)).size !==
      entries.length
  )
    return fail();
  return structuredClone(input) as unknown as GuildBackup;
}
function prefix(env: BackupEnv) {
  if (
    !/^[a-zA-Z0-9_-]{1,64}$/.test(env.ENVIRONMENT) ||
    !id(env.DISCORD_APPLICATION_ID)
  )
    throw new Error('Invalid backup scope');
  return `channel-map/${env.ENVIRONMENT}/${env.DISCORD_APPLICATION_ID}/`;
}
function bucket(env: BackupEnv) {
  if (!env.BACKUPS) throw new Error('Backup storage is not configured');
  return env.BACKUPS;
}
async function key(env: BackupEnv) {
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(env.BACKUP_KEY ?? ''), (c) => c.charCodeAt(0));
  } catch {
    throw new Error('Invalid backup key');
  }
  if (bytes.length !== 32) throw new Error('Invalid backup key');
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
}
function scoped(env: BackupEnv, name: string) {
  const rest = name.slice(prefix(env).length);
  if (
    !name.startsWith(prefix(env)) ||
    !/^(daily\/\d{4}-\d{2}-\d{2}|manual\/\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.json$/.test(
      rest,
    )
  )
    throw new Error('Invalid backup path');
}
export async function listBackups(env: BackupEnv): Promise<string[]> {
  let cursor: string | undefined;
  const names: string[] = [];
  do {
    const page = await bucket(env).list({ prefix: prefix(env), cursor });
    for (const item of page.objects) {
      try {
        scoped(env, item.key);
        names.push(item.key);
      } catch {
        /* Do not manage unrelated objects. */
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return names.sort().reverse();
}
export async function readBackup(
  env: BackupEnv,
  name: string,
): Promise<Backup> {
  scoped(env, name);
  const entry = await bucket(env).get(name);
  if (!entry || entry.size > 5 * 1024 * 1024)
    throw new Error('Backup missing or too large');
  const envelope = await entry.json<{ iv: string; ciphertext: string }>();
  const decode = (s: string) =>
    Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: decode(envelope.iv),
      additionalData: new TextEncoder().encode(name),
    },
    await key(env),
    decode(envelope.ciphertext),
  );
  const data = JSON.parse(new TextDecoder().decode(plain));
  if (
    !object(data) ||
    !keys(data, [
      'schemaVersion',
      'environment',
      'applicationId',
      'createdAt',
      'guilds',
      'registry',
    ]) ||
    data.schemaVersion !== 1 ||
    data.environment !== env.ENVIRONMENT ||
    data.applicationId !== env.DISCORD_APPLICATION_ID ||
    !integer(data.createdAt) ||
    !Array.isArray(data.guilds) ||
    data.guilds.length > 10 ||
    !Array.isArray(data.registry) ||
    data.registry.length > 10
  )
    throw new Error('Invalid backup manifest');
  const validatedGuilds = data.guilds.map(validateGuildBackup);
  data.guilds = validatedGuilds;
  if (
    new Set(validatedGuilds.map((g) => g.config.guildId)).size !==
    validatedGuilds.length
  )
    throw new Error('Duplicate guild backup');
  return data as unknown as Backup;
}
async function verifyAndRotate(env: BackupEnv, name: string, manual: boolean) {
  // Never retire a previous generation if the new one cannot be read back.
  // Repeat cleanup on the next hourly check if a prior delete failed.
  await readBackup(env, name);
  const family = prefix(env) + (manual ? 'manual/' : 'daily/');
  const existing = (await listBackups(env)).filter((k) => k.startsWith(family));
  for (const expired of existing.slice(7)) await bucket(env).delete(expired);
  return name;
}
export async function createBackup(
  env: BackupEnv,
  now: number,
  manual = false,
): Promise<string> {
  if (!integer(now)) throw new Error('Invalid backup time');
  const store = bucket(env);
  const encryptionKey = await key(env);
  const name =
    prefix(env) +
    (manual
      ? 'manual/' + String(now).padStart(13, '0') + '-' + crypto.randomUUID()
      : 'daily/' + new Date(now).toISOString().slice(0, 10)) +
    '.json';
  scoped(env, name);
  if (!manual && (await store.head(name))) {
    return verifyAndRotate(env, name, manual);
  }
  const guilds: GuildBackup[] = [];
  const registry: unknown[] = [];
  const allowed = allowedGuilds(env);
  if (!allowed.length) throw new Error('Empty backup allowlist');
  for (const guildId of allowed) {
    const stub = guildStub(env, guildId);
    const value = await stub.exportBackup(guildId);
    if (value) {
      const g = validateGuildBackup(value);
      if (g.config.guildId !== guildId)
        throw new Error('Backup guild mismatch');
      guilds.push(g);
    }
    const row = await env.REGISTRY_DB.prepare(
      'SELECT guild_id,state,generation,next_due_at,last_success_at,error,updated_at FROM registry WHERE guild_id=?',
    )
      .bind(guildId)
      .first();
    if (!value && row && row.state !== 'removed')
      throw new Error('Missing guild state for registered guild');
    if (row) registry.push(row);
  }
  const backup: Backup = {
    schemaVersion: 1,
    environment: env.ENVIRONMENT,
    applicationId: env.DISCORD_APPLICATION_ID,
    createdAt: now,
    guilds,
    registry,
  };
  const serialized = new TextEncoder().encode(JSON.stringify(backup));
  if (serialized.length > 3 * 1024 * 1024)
    throw new Error('Backup manifest too large');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(name) },
    encryptionKey,
    serialized,
  );
  const encode = (bytes: Uint8Array) => {
    let text = '';
    for (const b of bytes) text += String.fromCharCode(b);
    return btoa(text);
  };
  await store.put(
    name,
    JSON.stringify({
      iv: encode(iv),
      ciphertext: encode(new Uint8Array(encrypted)),
    }),
    {
      httpMetadata: { contentType: 'application/json' },
      ...(!manual ? { onlyIf: { etagDoesNotMatch: '*' } } : {}),
    },
  );
  // Concurrent daily attempts verify the same winning conditional write.
  return verifyAndRotate(env, name, manual);
}
