import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, commandFor, sqlText } from '../scripts/ops.mjs';
test('explicit environment and write authorization', () => {
  assert.throws(() => parseArgs(['review', '--guild', '1']));
  assert.throws(() => parseArgs(['--env', 'production', 'test-alert']));
  assert.throws(() =>
    parseArgs(['--env', 'local', 'review', '--guild', "1'; DROP TABLE x"]),
  );
});
test('restore preview and generation zero', () => {
  const p = parseArgs([
    '--env',
    'staging',
    'restore',
    '--guild',
    '100000000000000001',
    '--key',
    'channel-map/staging/100000000000000002/daily/2026-10-22.json',
    '--generation',
    '0',
  ]);
  assert.equal(p.payload.action, 'inspect');
  assert.equal(p.payload.generation, 0);
  const c = commandFor(p);
  assert.ok(c.args.includes('--remote'));
  assert.ok(!c.args.at(-1).includes(p.payload.key));
  assert.throws(() =>
    parseArgs(['--env', 'staging', 'inspect', '--key', "a'b"]),
  );
});
test('local command and dry run', () => {
  const p = parseArgs(['--env', 'local', 'test-alert', '--dry-run']);
  assert.equal(p.dryRun, true);
  assert.ok(commandFor(p).args.includes('--local'));
  assert.ok(!commandFor(p).args.includes('--env'));
  assert.equal(sqlText("'"), "CAST(X'27' AS TEXT)");
});
test('status query never inserts', () => {
  const p = parseArgs([
    '--env',
    'production',
    'status',
    '--id',
    '12345678-1234-1234-1234-123456789abc',
  ]);
  assert.match(commandFor(p).args.at(-1), /^SELECT/);
});
test('inspect can scope a listing to one guild', () => {
  const p = parseArgs([
    '--env',
    'staging',
    'inspect',
    '--key',
    'channel-map/staging/100000000000000002/daily/2026-10-22.json',
    '--guild',
    '100000000000000001',
  ]);
  assert.equal(p.payload.guildId, '100000000000000001');
  assert.equal(p.payload.action, 'inspect');
});
