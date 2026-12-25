import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export function detectSecrets(text) {
  const findings = [];
  const patterns = [
    [
      'discord-webhook',
      /https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]{24,}/i,
    ],
    ['private-key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
    [
      'discord-token',
      /\b[A-Za-z0-9_-]{23,30}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,110}\b/,
    ],
    ['discord-mfa-token', /\bmfa\.[A-Za-z0-9_-]{80,}\b/],
    [
      'github-token',
      /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/,
    ],
  ];
  for (const [kind, pattern] of patterns) {
    if (pattern.test(text)) findings.push(kind);
  }
  const assignments =
    /(?:DISCORD_BOT_TOKEN|DISCORD_TOKEN|CLOUDFLARE_API_TOKEN|CF_API_TOKEN|ADMIN_API_TOKEN|BACKUP_KEY)\s*["']?\s*[:=]\s*["']?([A-Za-z0-9_+.\/=\-]{20,})/g;
  for (const match of text.matchAll(assignments)) {
    if (!/^(?:replace-|example-|dummy-|test-|your-)/i.test(match[1])) {
      findings.push('credential-assignment');
    }
  }
  return [...new Set(findings)];
}

function git(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function scan({ history = false } = {}) {
  const root = resolve(git(['rev-parse', '--show-toplevel']).trim());
  const paths = git([
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '-z',
  ])
    .split('\0')
    .filter(Boolean);
  let checked = 0;
  const findings = [];
  for (const name of new Set(paths)) {
    const path = resolve(root, name);
    if (!path.startsWith(root + sep))
      throw new Error('Out-of-repository file.');
    let stat;
    try {
      stat = lstatSync(path);
    } catch (error) {
      if (error.code === 'ENOENT') continue; // staged deletion
      throw error;
    }
    if (stat.isSymbolicLink())
      throw new Error(`Refusing to follow symlink: ${name}`);
    if (!stat.isFile()) continue;
    if (stat.size > 5 * 1024 * 1024)
      throw new Error(`File needs separate review (>5 MiB): ${name}`);
    const data = readFileSync(path);
    for (const kind of detectSecrets(data.toString('utf8')))
      findings.push(`${name}: ${kind}`);
    checked++;
  }
  if (history) {
    if (git(['rev-parse', '--is-shallow-repository']).trim() === 'true') {
      throw new Error('History scan requires a full clone (fetch-depth: 0).');
    }
    const ids = new Set(
      git(['rev-list', '--objects', '--all'])
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split(' ')[0]),
    );
    for (const id of ids) {
      if (!/^[a-f0-9]{40,64}$/.test(id))
        throw new Error('Invalid Git object ID.');
      if (git(['cat-file', '-t', id]).trim() !== 'blob') continue;
      if (Number(git(['cat-file', '-s', id]).trim()) > 5 * 1024 * 1024) {
        throw new Error(`History blob needs separate review (>5 MiB): ${id}`);
      }
      for (const kind of detectSecrets(git(['cat-file', 'blob', id]))) {
        findings.push(`history object ${id}: ${kind}`);
      }
      checked++;
    }
  }
  for (const finding of findings) console.error(finding);
  console.log(
    `Checked ${checked} files/objects; ${findings.length} potential secrets. Values are never printed.`,
  );
  return findings.length === 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    if (process.argv.slice(2).some((arg) => arg !== '--history'))
      throw new Error('Usage: node scripts/scan-secrets.mjs [--history]');
    if (!scan({ history: process.argv.includes('--history') }))
      process.exitCode = 1;
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : 'Secret scan failed.',
    );
    process.exitCode = 1;
  }
}
