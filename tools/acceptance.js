import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeCapture } from '../src/capture/reader.js';
import { compileWorkload, insertLoss, recordWorkload } from '../tests/fixtures/native-workload.js';

const root = await mkdtemp(join(tmpdir(), 'lensline-acceptance-'));
const store = join(root, 'archive');
const goodA = '1'.repeat(32);
const goodB = '2'.repeat(32);
const gap = '3'.repeat(32);
const cli = (command, ...args) => JSON.parse(execFileSync(
  process.execPath, ['src/main.js', command, '--store', store, ...args], { encoding: 'utf8' },
));
const intake = input => [
  '--capture', input.capture, '--catalog', input.catalog, '--workload', input.workload,
];

try {
  const workload = await compileWorkload(root);
  const baseline = await recordWorkload(root, workload, 0, goodA);
  const candidate = await recordWorkload(root, workload, 1, goodB);
  const damaged = await recordWorkload(root, workload, 0, gap, insertLoss);
  assert.deepEqual(baseline.values, [108, 108]);
  assert.deepEqual(candidate.values, [116, 116]);

  const first = cli('ingest', ...intake(baseline));
  const second = cli('ingest', ...intake(candidate));
  const damagedResult = cli('ingest', ...intake(damaged));
  assert.equal(first.coverage.state, 'complete');
  assert.equal(second.coverage.state, 'complete');
  assert.equal(damagedResult.coverage.state, 'qualified');

  const retry = cli('ingest', ...intake(baseline));
  assert.equal(retry.reused, true);
  assert.equal(retry.digest, first.digest);
  const map = cli('read', '--session', goodA, '--view', 'mappings').items[0];
  assert.equal(BigInt(map.bias), baseline.events[0].bias);
  assert.equal(map.digest, workload.variants[0].digest);
  const calls = cli('read', '--session', goodA, '--view', 'calls').items;
  assert.equal(calls.length, 8);
  assert.equal(calls[1].resolution.symbol.name, 'calibrate');
  assert.equal(calls[1].parentSeq, calls[0].entrySeq);
  const children = calls.filter(call => call.parentSeq === calls[0].entrySeq);
  assert.equal(
    BigInt(calls[0].inclusiveNs) - BigInt(calls[0].exclusiveNs),
    children.reduce((total, call) => total + BigInt(call.inclusiveNs), 0n),
  );

  const validComparison = cli('compare', '--baseline', goodA, '--candidate', goodB);
  assert.deepEqual(validComparison.groups.map(group => group.status), ['comparable', 'comparable']);
  const qualifiedComparison = cli('compare', '--baseline', goodA, '--candidate', gap);
  assert.ok(qualifiedComparison.groups.every(group => group.status === 'evidence-limited'));
  const diagnoses = cli('read', '--session', gap, '--view', 'diagnostics').items;
  const partial = cli('read', '--session', gap, '--view', 'calls').items;
  assert.ok(diagnoses.some(row => row.code === 'reported-loss' && row.dropped === 3));
  assert.ok(partial.some(call => call.status === 'capture-loss' && call.inclusiveNs === null));
  assert.ok(partial.some(call => call.call === 20 && call.status === 'complete'));

  const broken = join(root, 'truncated.ctrc');
  await writeFile(broken, (await readFile(baseline.capture)).subarray(0, -5));
  const rejected = spawnSync(process.execPath, [
    'src/main.js', 'ingest', '--store', store, ...intake({ ...baseline, capture: broken }),
  ], { encoding: 'utf8' });
  assert.equal(rejected.status, 1);
  assert.equal(JSON.parse(rejected.stderr).code, 'TRUNCATED');

  // Local-counter instrumentation: a call enters on one core/domain and exits
  // on another. The operator must tell a real regression apart from a delta
  // the field clock uncertainty can still explain.
  const counterBase = 'a1'.repeat(16);
  const counterLoud = 'a2'.repeat(16);
  const counterQuiet = 'a3'.repeat(16);
  const counterGap = 'a4'.repeat(16);
  const counterBias = 0x700000000000n;
  const collectOff = workload.variants[0].image.symbols.find(symbol => symbol.name === 'collect_mean').start;
  function counterEvents(session, variantIndex, exitTick, domainTwoRange) {
    const digest = workload.variants[variantIndex].digest;
    const domainTwo = {
      kind: 'calibration', time: 0n, lane: 0, domain: 2, calibration: 2,
      fromTick: 0n, toTick: BigInt(domainTwoRange ?? 1_000_000),
      numNs: 1n, denTicks: 1n, errorNs: 5n,
    };
    return [
      {
        kind: 'calibration', time: 0n, lane: 0, domain: 1, calibration: 1,
        fromTick: 0n, toTick: 1_000_000n, numNs: 1n, denTicks: 1n, errorNs: 5n,
      },
      domainTwo,
      { kind: 'map', time: 10n, lane: 0, instance: 1, domain: 1, artifact: digest, bias: counterBias },
      { kind: 'enter', time: 100n, lane: 1, call: 10, domain: 1, pc: counterBias + collectOff },
      { kind: 'exit', time: BigInt(exitTick), lane: 1, call: 10, domain: 2 },
      { kind: 'unmap', time: 300n, lane: 0, instance: 1, domain: 1 },
    ];
  }
  const writeCounter = (session, variantIndex, exitTick, domainTwoRange) => {
    const path = join(root, session + '.ctrc');
    return writeFile(path, encodeCapture(
      session, counterEvents(session, variantIndex, exitTick, domainTwoRange), 2,
    )).then(() => path);
  };
  const basePath = await writeCounter(counterBase, 0, 200);
  const loudPath = await writeCounter(counterLoud, 1, 260);
  const quietPath = await writeCounter(counterQuiet, 1, 205);
  const gapPath = await writeCounter(counterGap, 0, 200, 150);
  const counterIntake = path => ['--capture', path, '--catalog', workload.catalog, '--workload', 'counter-workload-v1'];
  const baseReceipt = cli('ingest', ...counterIntake(basePath));
  cli('ingest', ...counterIntake(loudPath));
  cli('ingest', ...counterIntake(quietPath));
  const gapReceipt = cli('ingest', ...counterIntake(gapPath));
  assert.equal(baseReceipt.coverage.state, 'complete');
  assert.equal(gapReceipt.coverage.state, 'qualified');
  const gapCall = cli('read', '--session', counterGap, '--view', 'calls').items[0];
  assert.equal(gapCall.timing.status, 'untimed');

  const loudCompare = cli('compare', '--baseline', counterBase, '--candidate', counterLoud);
  const quietCompare = cli('compare', '--baseline', counterBase, '--candidate', counterQuiet);
  const loudGroup = loudCompare.groups.find(group => group.symbol === 'collect_mean');
  const quietGroup = quietCompare.groups.find(group => group.symbol === 'collect_mean');
  // Baseline elapsed 100 ticks; loud adds 60 (> the +/-10 combined bound),
  // quiet adds only 5 (inside the bound).
  assert.equal(loudGroup.inclusive.confidence, 'confirmed-slower');
  assert.equal(quietGroup.inclusive.confidence, 'within-clock-uncertainty');
  const gapCompare = cli('compare', '--baseline', counterBase, '--candidate', counterGap);
  assert.equal(gapCompare.groups[0].status, 'evidence-limited');
  assert.deepEqual(
    cli('list').sessions,
    [goodA, goodB, gap, counterGap, counterBase, counterQuiet, counterLoud].sort(),
  );

  process.stdout.write(JSON.stringify({
    versions: workload.variants.map(variant => variant.digest),
    symbols: validComparison.groups.map(group => group.symbol),
    observedMean: { baseline: baseline.values[0], candidate: candidate.values[0] },
    cleanCalls: first.counts.complete,
    partialCalls: damagedResult.counts.incomplete,
    recoveredCalls: partial.filter(call => call.status === 'complete' && call.epoch === 1).length,
    suppressedComparisons: qualifiedComparison.groups.length,
    retryDigestMatched: retry.digest === first.digest,
    truncatedRejected: JSON.parse(rejected.stderr).code,
    counterClock: loudCompare.clock,
    counterConfirmedDelta: loudGroup.inclusive.confidence,
    counterExplainedDelta: quietGroup.inclusive.confidence,
    counterGapState: gapReceipt.coverage.state,
  }) + '\n');
} finally {
  await rm(root, { recursive: true, force: true });
}
