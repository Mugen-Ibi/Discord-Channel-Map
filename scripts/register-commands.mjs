import { pathToFileURL } from 'node:url';

const channelOption = (types) => ({
  type: 7,
  name: 'channel',
  description: '対象チャンネル',
  required: true,
  channel_types: types,
});
const subcommand = (name, description, options) => ({
  type: 1,
  name,
  description,
  ...(options ? { options } : {}),
});

export const mapCommand = {
  type: 1,
  name: 'map',
  description: 'チャンネルマップを管理します',
  default_member_permissions: '32',
  dm_permission: false,
  options: [
    subcommand('setup', '案内先を設定し更新を要求', [channelOption([0, 5])]),
    subcommand('refresh', '最新構成との照合を要求'),
    subcommand('status', '設定と更新状態を確認'),
    {
      type: 2,
      name: 'exclude',
      description: '掲載対象から除外する項目を管理',
      options: [
        subcommand('add', '掲載対象から除外', [
          channelOption([0, 2, 4, 5, 13, 15, 16]),
        ]),
        subcommand('remove', '除外設定を解除', [
          channelOption([0, 2, 4, 5, 13, 15, 16]),
        ]),
      ],
    },
    subcommand('disable', '自動更新を停止（既存の案内は残ります）'),
    subcommand('remove', '案内と設定の削除を確認'),
  ],
};

export async function registerCommands(
  args = process.argv.slice(2),
  env = process.env,
  send = fetch,
) {
  const allowed = new Set(['--global', '--dry-run']);
  if (args.some((arg) => !allowed.has(arg))) {
    throw new Error(
      'Usage: node scripts/register-commands.mjs [--global] [--dry-run]',
    );
  }
  const global = args.includes('--global');
  if (args.includes('--dry-run')) {
    console.log(JSON.stringify(mapCommand, null, 2));
    return;
  }
  const token = env.DISCORD_BOT_TOKEN;
  const appId = env.DISCORD_APPLICATION_ID;
  const guildId = env.DISCORD_TEST_GUILD_ID;
  if (!token || !/^\d{17,20}$/.test(appId ?? '')) {
    throw new Error(
      'DISCORD_BOT_TOKEN and a valid DISCORD_APPLICATION_ID are required.',
    );
  }
  if (!global && !/^\d{17,20}$/.test(guildId ?? '')) {
    throw new Error(
      'Set DISCORD_TEST_GUILD_ID for guild registration; --global is required for global registration.',
    );
  }
  const base = `https://discord.com/api/v10/applications/${appId}`;
  const url = global
    ? `${base}/commands`
    : `${base}/guilds/${guildId}/commands`;
  // POST upserts only the command with this name; other application commands remain intact.
  const response = await send(url, {
    method: 'POST',
    headers: {
      Authorization: `Bot ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(mapCommand),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    // Response bodies may contain application information; do not print them.
    throw new Error(
      `Discord command registration failed (HTTP ${response.status}).`,
    );
  }
  console.log(`Registered /map in ${global ? 'global' : 'test guild'} scope.`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  registerCommands().catch((error) => {
    console.error(
      error instanceof Error ? error.message : 'Command registration failed.',
    );
    process.exitCode = 1;
  });
}
