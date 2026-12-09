import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { encodeCapture } from '../src/capture/reader.js';
import { sha256 } from '../src/capture/wire.js';
import { compileWorkload } from './fixtures/native-workload.js';
import { Archive } from '../src/report/archive.js';
import { analyze } from '../src/lab.js';

let root;
let workload;
const baseline = 'ab'.repeat(16);
const candidate = 'cd'.repeat(16);
const bias = 0x700000000000n;

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

function symbolOffset(image, name) {
  const symbol = image.symbols.find(row => row.name === name);
  assert.ok(symbol, name);
  return symbol.start;
}

// Two counter domains stand in for two cores; the call enters on domain 1 and
// exits on domain 2 after migration. Each domain carries its own calibration.
function counterCapture(session, digest, variantIndex) {
  const variant = workload.variants[variantIndex];
  const { image } = variant;
  const collect = symbolOffset(image, 'collect_mean');
  const calibrate = symbolOffset(image, 'calibrate');
  const shift = variantIndex === 0 ? 0n : 40n;
  const events = [
    {
      kind: 'calibration', time: 0n, lane: 0, domain: 1, calibration: 1,
      fromTick: 0n, toTick: 1_000_000n, numNs: 1n, denTicks: 1n, errorNs: 3n,
    },
    {
      kind: 'calibration', time: 0n, lane: 0, domain: 2, calibration: 2,
      fromTick: 0n, toTick: 1_000_000n, numNs: 1n, denTicks: 1n, errorNs: 3n,
    },
    { kind: 'map', time: 10n, lane: 0, instance: 1, domain: 1, artifact: digest, bias },
    { kind: 'enter', time: 100n, lane: 1, call: 10, domain: 1, pc: bias + collect },
    { kind: 'enter', time: 110n, lane: 1, call: 11, domain: 1, pc: bias + calibrate },
    // Migration to domain 2; raw tick 50 is unrelated to domain 1's tick space.
    { kind: 'exit', time: 50n + shift, lane: 1, call: 11, domain: 2 },
    { kind: 'enter', time: 130n, lane: 1, call: 12, domain: 1, pc: bias + calibrate },
    { kind: 'exit', time: 70n + shift, lane: 1, call: 12, domain: 2 },
    { kind: 'exit', time: 200n, lane: 1, call: 10, domain: 1 },
    { kind: 'unmap', time: 210n, lane: 0, instance: 1, domain: 1 },
  ];
  return encodeCapture(session, events, 2);
}

const cli = (command, ...args) => JSON.parse(execFileSync(
  process.execPath, ['src/main.js', command, '--store', join(root, 'archive'), ...args],
  { encoding: 'utf8' },
));

test('counter captures archive, re-verify, page and compare through the CLI', async () => {
  root = await mkdtemp(join(tmpdir(), 'lensline-counter-'));
  workload = await compileWorkload(root);
  const captures = new Map([
    [baseline, counterCapture(baseline, workload.variants[0].digest, 0)],
    [candidate, counterCapture(candidate, workload.variants[1].digest, 1)],
  ]);
  for (const [session, bytes] of captures) {
    await writeFile(join(root, session + '.ctrc'), bytes);
  }
  const intake = session => [
    '--capture', join(root, session + '.ctrc'),
    '--catalog', workload.catalog,
    '--workload', 'counter-workload-v1',
  ];
  const first = cli('ingest', ...intake(baseline));
  assert.equal(first.coverage.state, 'complete');
  const second = cli('ingest', ...intake(candidate));
  assert.equal(second.coverage.state, 'complete');

  const shown = cli('show', '--session', baseline);
  assert.equal(shown.evidence.clock, 'counter-local-v1');
  assert.equal(shown.calibrationCount, 2);
  assert.deepEqual(shown.counts.migratedComplete > 0 ? shown.counts : shown.counts, shown.counts);
  assert.ok(shown.counts.migratedComplete >= 2);
  assert.equal(shown.counts.untimedComplete, 0);

  const calls = cli('read', '--session', baseline, '--view', 'calls').items;
  const migrated = calls.filter(call => call.timing?.migrated);
  assert.ok(migrated.length >= 2);
  for (const call of migrated) {
    assert.equal(call.timing.status, 'calibrated');
    assert.ok(BigInt(call.timing.errorNs) >= 6n);
  }
  const calibrations = cli('read', '--session', baseline, '--view', 'calibrations').items;
  assert.deepEqual(calibrations.map(row => row.domain), [1, 2]);
  const mappings = cli('read', '--session', baseline, '--view', 'mappings').items;
  assert.equal(mappings[0].load.domain, 1);
  assert.equal(mappings[0].load.timeNs.numerator, '10');

  // Re-running the analysis over the original bytes must reproduce the snapshot.
  const archive = new Archive(join(root, 'archive'));
  const rebuilt = await analyze({
    capture: join(root, baseline + '.ctrc'),
    catalog: workload.catalog,
    workload: 'counter-workload-v1',
  });
  const stored = await archive.read(baseline);
  assert.equal(sha256(Buffer.from(JSON.stringify(rebuilt))), sha256(Buffer.from(JSON.stringify(stored.report))));

  const verified = cli('verify', '--session', baseline, '--expect', first.digest,
    '--capture', join(root, baseline + '.ctrc'), '--catalog', workload.catalog);
  assert.equal(verified.status, 'verified-replay');
  assert.equal(verified.evidenceState, 'complete');

  const comparison = cli('compare', '--baseline', baseline, '--candidate', candidate);
  assert.equal(comparison.clock, 'counter-local-v1');
  assert.deepEqual([...new Set(comparison.groups.map(group => group.status))], ['comparable']);
  const collect = comparison.groups.find(group => group.symbol === 'collect_mean');
  assert.equal(collect.inclusive.confidence, 'within-clock-uncertainty');
});

test('a counter capture with an out-of-range exit stays archived as a qualified gap', async () => {
  const digest = workload.variants[0].digest;
  const collect = symbolOffset(workload.variants[0].image, 'collect_mean');
  const session = 'ef'.repeat(16);
  const events = [
    {
      kind: 'calibration', time: 0n, lane: 0, domain: 1, calibration: 1,
      fromTick: 0n, toTick: 150n, numNs: 1n, denTicks: 1n, errorNs: 2n,
    },
    { kind: 'map', time: 10n, lane: 0, instance: 1, domain: 1, artifact: digest, bias },
    { kind: 'enter', time: 100n, lane: 1, call: 1, domain: 1, pc: bias + collect },
    { kind: 'exit', time: 200n, lane: 1, call: 1, domain: 1 },
    { kind: 'unmap', time: 210n, lane: 0, instance: 1, domain: 1 },
  ];
  const path = join(root, session + '.ctrc');
  await writeFile(path, encodeCapture(session, events, 2));
  const receipt = cli('ingest', '--capture', path, '--catalog', workload.catalog,
    '--workload', 'counter-workload-v1');
  assert.equal(receipt.coverage.state, 'qualified');
  const row = cli('read', '--session', session, '--view', 'calls').items[0];
  assert.equal(row.status, 'complete');
  assert.equal(row.timing.status, 'untimed');
  assert.equal(row.timing.exit.reason, 'out-of-calibration-range');
  const diagnostics = cli('read', '--session', session, '--view', 'diagnostics').items;
  assert.ok(diagnostics.some(item => item.code === 'untimed-call'));
});
