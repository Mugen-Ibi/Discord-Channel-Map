import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const actions = new Set([
  'review',
  'backup',
  'list',
  'inspect',
  'restore',
  'adopt',
  'absent',
  'adopt-legacy',
  'retry',
  'failures',
  'test-alert',
  'status',
]);
const fields = {
  guild: 'guildId',
  channel: 'channelId',
  message: 'messageId',
  key: 'key',
  marker: 'marker',
  generation: 'generation',
  job: 'jobId',
  id: 'id',
  env: 'environment',
};
export function parseArgs(args) {
  const options = {};
  let action;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      if (action) throw Error('Only one action is allowed');
      action = arg;
      continue;
    }
    const name = arg.slice(2);
    if (['apply', 'dry-run'].includes(name)) {
      options[name] = true;
      continue;
    }
    if (!Object.hasOwn(fields, name) || options[fields[name]] !== undefined)
      throw Error(`Unknown or repeated option: ${arg}`);
    const value = args[++i];
    if (!value || value.startsWith('--')) throw Error(`Missing value: ${arg}`);
    options[fields[name]] = value;
  }
  if (!actions.has(action)) throw Error('Specify a supported action');
  if (!['local', 'staging', 'production'].includes(options.environment))
    throw Error('Explicit --env local|staging|production is required');
  for (const name of ['guildId', 'channelId', 'messageId'])
    if (options[name] !== undefined && !/^\d{17,20}$/.test(options[name]))
      throw Error(`Invalid ${name}`);
  if (
    options.key &&
    (options.key.length > 256 ||
      !/^channel-map\/[a-zA-Z0-9_-]+\/\d{17,20}\/(daily|manual)\/[a-f0-9-]+\.json$/.test(
        options.key,
      ))
  )
    throw Error('Use a key returned by list');
  if (options.generation !== undefined) {
    if (!/^\d+$/.test(options.generation)) throw Error('Invalid generation');
    options.generation = Number(options.generation);
    if (!Number.isSafeInteger(options.generation))
      throw Error('Invalid generation');
  }
  if (
    options.marker !== undefined &&
    !/^\[channel-map:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\]$/i.test(
      options.marker,
    )
  )
    throw Error('Invalid marker');
  if (options.id !== undefined && !/^[0-9a-f-]{36}$/i.test(options.id))
    throw Error('Invalid job id');
  if (options.jobId !== undefined && !/^\d{17,20}:\d+$/.test(options.jobId))
    throw Error('Invalid retry job');
  const required = {
    review: ['guildId'],
    inspect: ['key'],
    restore: ['guildId', 'key', 'generation'],
    adopt: ['guildId', 'generation', 'marker', 'messageId'],
    absent: ['guildId', 'generation', 'marker'],
    'adopt-legacy': ['guildId', 'channelId', 'messageId'],
    retry: ['jobId'],
    status: ['id'],
  };
  for (const name of required[action] ?? [])
    if (options[name] === undefined) throw Error(`Missing ${name}`);
  const optional = action === 'inspect' ? ['guildId'] : [];
  for (const name of Object.keys(options))
    if (
      ![
        'environment',
        'apply',
        'dry-run',
        ...optional,
        ...(required[action] ?? []),
      ].includes(name)
    )
      throw Error(`Unexpected ${name}`);
  if (options.apply && options['dry-run'])
    throw Error('--apply and --dry-run cannot be combined');
  let effective = action;
  if (!options.apply) {
    if (action === 'restore') effective = 'inspect';
    if (['adopt', 'absent'].includes(action)) effective = 'review';
    if (
      ['adopt-legacy', 'retry', 'test-alert'].includes(action) &&
      !options['dry-run']
    )
      throw Error(`${action} requires --apply`);
  }
  const { id, 'dry-run': dryRun, ...payload } = options;
  return { payload: { ...payload, action: effective }, id, dryRun: !!dryRun };
}
export const sqlText = (value) =>
  `CAST(X'${Buffer.from(String(value), 'utf8').toString('hex')}' AS TEXT)`;
export function commandFor(parsed, id = randomUUID(), now = Date.now()) {
  const query =
    parsed.payload.action === 'status'
      ? `SELECT * FROM operator_jobs WHERE id=${sqlText(parsed.id)};`
      : `INSERT INTO operator_jobs(id,payload,state,created_at) VALUES(${sqlText(id)},${sqlText(JSON.stringify(parsed.payload))},'queued',${now});`;
  const env = parsed.payload.environment;
  return {
    id: parsed.payload.action === 'status' ? parsed.id : id,
    args: [
      'd1',
      'execute',
      'REGISTRY_DB',
      ...(env === 'local' ? ['--local'] : ['--env', env, '--remote']),
      '--json',
      '--command',
      query,
    ],
  };
}
export function main(args) {
  const parsed = parseArgs(args);
  const command = commandFor(parsed);
  if (parsed.dryRun) {
    console.log(
      JSON.stringify({ dryRun: true, payload: parsed.payload }, null, 2),
    );
    return;
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = spawnSync(
    process.execPath,
    [path.join(root, 'node_modules/wrangler/bin/wrangler.js'), ...command.args],
    { cwd: root, encoding: 'utf8', shell: false, timeout: 90000 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw Error(result.stderr || result.stdout || 'Wrangler failed');
  const output = JSON.parse(result.stdout);
  if (parsed.payload.action !== 'status') {
    console.log(
      `Job ${command.id}\nCheck: npm run ops -- --env ${parsed.payload.environment} status --id ${command.id}`,
    );
    return;
  }
  for (const entry of Array.isArray(output) ? output : [output])
    for (const row of entry.results ?? [])
      for (const key of ['payload', 'result'])
        if (typeof row[key] === 'string') {
          try {
            row[key] = JSON.parse(row[key]);
          } catch {
            /* preserve non-JSON diagnostics */
          }
        }
  console.log(JSON.stringify(output, null, 2));
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
