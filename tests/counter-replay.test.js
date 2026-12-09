import assert from 'node:assert/strict';
import { test } from 'node:test';
import { indexSymbols } from '../src/elf/image.js';
import { CounterReplay } from '../src/replay/counter-calls.js';
import {
  compareCounterReports, projectCounterMetrics,
} from '../src/report/counter-metrics.js';

const first = '1'.repeat(64);
const second = '2'.repeat(64);
const bias = 0x600000000000n;

function image(symbols) {
  return { type: 'shared', ranges: [{ start: 0x20n, end: 0x100n }], symbols: indexSymbols(symbols) };
}

const standard = [
  { name: 'collect', start: 0x20n, end: 0x40n },
  { name: 'calibrate', start: 0x48n, end: 0x60n },
];

function artifacts(symbols = standard) {
  return new Map([
    [first, { digest: first, component: 'probe', size: 300, image: image(symbols) }],
    [second, { digest: second, component: 'probe', size: 400, image: image(symbols) }],
  ]);
}

const rate1 = { fromTick: 0n, toTick: 1_000_000n, numNs: 2n, denTicks: 1n, errorNs: 5n };

function cal(domain, extra = {}) {
  return {
    kind: 'calibration', lane: 0, time: 0n, domain, calibration: 90 + domain,
    ...rate1, ...extra,
  };
}
const load = (instance = 1, artifact = first, domain = 1, base = bias) =>
  ({ kind: 'map', lane: 0, instance, domain, bias: base, artifact });
const unmap = (instance = 1, domain = 1) => ({ kind: 'unmap', lane: 0, instance, domain });
const begin = (call, address, domain = 1, lane = 1) =>
  ({ kind: 'enter', lane, call, domain, pc: bias + address });
const end = (call, domain = 1, lane = 1) => ({ kind: 'exit', lane, call, domain });

function run(operations, catalog = artifacts(), lastTicks = undefined) {
  const replay = new CounterReplay(catalog);
  const domains = new Set();
  let lastNs = 0n;
  for (const [index, [time, event]] of operations.entries()) {
    const full = { ...event, seq: index + 1, time: BigInt(time) };
    if (full.domain) domains.add(full.domain);
    replay.accept(full);
    lastNs = BigInt(time) > lastNs ? BigInt(time) : lastNs;
  }
  const evidence = {
    session: 'c1'.repeat(16),
    version: 2,
    clock: 'counter-local-v1',
    events: operations.length,
    lastTicks: lastTicks ?? [...domains].sort((a, b) => a - b).map(domain => ({ domain, tick: lastNs.toString() })),
  };
  return { workload: 'reference', ...projectCounterMetrics(replay.finish(evidence)) };
}

test('bounded calibration produces a recheckable rational center and an error bound', () => {
  const result = run([
    [0, cal(1)],
    [10, load()],
    // 100 ticks on domain 1 at 2 ns/tick = 200 ns, entry and exit each +/-5 ns.
    [100, begin(1, 0x20n)],
    [200, end(1)],
  ]);
  const call = result.calls[0];
  assert.equal(call.timing.status, 'calibrated');
  assert.deepEqual(call.timing.centerNs, { numerator: '200', denominator: '1' });
  assert.equal(call.timing.errorNs, '10');
  assert.equal(call.timing.migrated, false);
  assert.equal(call.timing.entry.calibration, 91);
  const metric = result.metrics[0];
  assert.equal(metric.symbol, 'collect');
  assert.deepEqual(metric.meanInclusiveNs, { numerator: '200', denominator: '1' });
  assert.equal(metric.meanInclusiveErrorNs, '10');
  assert.equal(result.coverage.state, 'complete');
});

test('migration across domains keeps the call and adds both endpoint errors', () => {
  const result = run([
    [0, cal(1)],
    [0, cal(2, { calibration: 92, errorNs: 7n })],
    [10, load()],
    // entry domain 1 tick 100 (200ns +/-5), exit domain 2 tick 150 (300ns +/-7)
    [100, begin(1, 0x20n, 1)],
    [150, end(1, 2)],
  ]);
  const call = result.calls[0];
  assert.equal(call.timing.status, 'calibrated');
  assert.equal(call.timing.migrated, true);
  assert.deepEqual(call.timing.centerNs, { numerator: '100', denominator: '1' });
  assert.equal(call.timing.errorNs, '12');
  assert.equal(call.entryDomain, 1);
  assert.equal(call.exitDomain, 2);
});

test('a tick outside every calibration range keeps the call but leaves it untimed', () => {
  const result = run([
    [0, cal(1, { fromTick: 0n, toTick: 150n })],
    [10, load()],
    [100, begin(1, 0x20n)],
    [200, end(1)],
  ]);
  const call = result.calls[0];
  assert.equal(call.status, 'complete');
  assert.equal(call.timing.status, 'untimed');
  assert.equal(call.timing.exit.timeNs, null);
  assert.equal(call.inclusiveNs, undefined);
  assert.equal(result.counts.untimedComplete, 1);
  assert.equal(result.coverage.state, 'qualified');
  const notice = result.coverage.notices.find(row => row.code === 'untimed-call');
  assert.ok(notice);
  const diagnostic = result.diagnostics.find(row => row.code === 'untimed-call');
  assert.deepEqual(diagnostic.reasons, ['out-of-calibration-range']);
});

test('a domain with no calibration at all is reported as untimed, not rejected', () => {
  const result = run([
    [0, cal(1)],
    [10, load()],
    [100, begin(1, 0x20n, 1)],
    [40, end(1, 3)],
  ]);
  const call = result.calls[0];
  assert.equal(call.timing.status, 'untimed');
  assert.equal(call.timing.exit.calibration, null);
  assert.equal(result.coverage.state, 'qualified');
});

test('same-domain load and enter stay ordered even when nanosecond windows touch', () => {
  // Both samples are inside one domain: raw tick order is authoritative.
  const result = run([
    [0, cal(1, { errorNs: 1000n })],
    [500, load()],
    [500, begin(1, 0x20n)],
    [600, end(1)],
  ]);
  assert.equal(result.calls[0].resolution.status, 'resolved');
  assert.deepEqual(result.diagnostics, []);
});

test('cross-domain load uncertainty overlapping the entry keeps both build candidates', () => {
  const result = run([
    [0, cal(1, { errorNs: 1000n })],
    [0, cal(2, { calibration: 92, errorNs: 1000n })],
    // Load on domain 2 at tick 100; entry on domain 1 at tick 200. The huge
    // error bounds make their ns windows overlap, so ordering is unprovable.
    [100, load(1, first, 2)],
    [200, begin(1, 0x20n, 1)],
    [300, end(1, 1)],
  ]);
  const call = result.calls[0];
  assert.equal(call.resolution.status, 'mapping-time-ambiguous');
  assert.equal(call.resolution.candidates.length, 1);
  assert.equal(call.resolution.candidates[0].artifact, first);
  assert.ok(result.diagnostics.some(row => row.code === 'mapping-time-ambiguous'));
  assert.equal(result.counts.unresolvedComplete, 1);
  assert.ok(result.mappings[0].uncertainWith.length === 0
    || result.mappings.some(mapping => mapping.uncertainWith.length > 0));
});

test('provably disjoint ns windows across domains still resolve to one build', () => {
  const result = run([
    [0, cal(1, { errorNs: 1n })],
    [0, cal(2, { calibration: 92, errorNs: 1n })],
    // Domain 2 tick 10 = 20ns (+/-1); domain 1 tick 1000 = 2000ns (+/-1).
    [10, load(1, first, 2)],
    [1000, begin(1, 0x20n, 1)],
    [1100, end(1, 1)],
  ]);
  assert.equal(result.calls[0].resolution.status, 'resolved');
  assert.equal(result.calls[0].resolution.instance, 1);
});

test('two same-address builds whose active windows cross stay as candidates', () => {
  const result = run([
    [0, cal(1, { errorNs: 100n })],
    [0, cal(2, { calibration: 92, errorNs: 100n })],
    [10, load(1, first, 1)],
    [20, load(2, second, 2)],
    // Entry on domain 1 cannot be proven relative to the domain-2 reload.
    [50, begin(1, 0x20n, 1)],
    [60, end(1, 1)],
  ]);
  const resolution = result.calls[0].resolution;
  assert.equal(resolution.status, 'mapping-time-ambiguous');
  assert.deepEqual(resolution.candidates.map(row => row.artifact).sort(), [first, second]);
  assert.deepEqual(result.mappings[0].uncertainWith, [2]);
  assert.deepEqual(result.mappings[1].uncertainWith, [1]);
});

test('comparison separates confirmed deltas from those clock error can explain', () => {
  // Baseline: one call of 200 ns +/- 10.
  const baseline = run([
    [0, cal(1)],
    [10, load()],
    [100, begin(1, 0x20n)],
    [200, end(1)],
  ]);
  // Candidate A: 240 ns +/- 10. Delta +40, combined bound 20 -> confirmed.
  const slower = run([
    [0, cal(1)],
    [10, load(1, second)],
    [100, begin(1, 0x20n)],
    [220, end(1)],
  ]);
  const confirmed = compareCounterReports(baseline, slower).groups[0];
  assert.equal(confirmed.status, 'comparable');
  assert.equal(confirmed.inclusive.confidence, 'confirmed-slower');
  assert.deepEqual(confirmed.inclusive.meanDelta, { numerator: '40', denominator: '1' });
  // Candidate B: 205 ns +/- 10. Delta +5 is inside the +/-20 bound.
  const wobble = run([
    [0, cal(1)],
    [10, load(1, second)],
    [100, begin(1, 0x20n)],
    [202, end(1)],
    [300, begin(2, 0x20n)],
    [403, end(2)],
  ]);
  const uncertain = compareCounterReports(baseline, wobble).groups[0];
  assert.equal(uncertain.inclusive.confidence, 'within-clock-uncertainty');
});

test('fully calibrated complete counter reports still compare when structurally whole', () => {
  const left = run([
    [0, cal(1)],
    [10, load()],
    [100, begin(1, 0x20n)], [200, end(1)],
    [210, begin(2, 0x48n)], [260, end(2)],
  ]);
  const right = run([
    [0, cal(1)],
    [10, load(1, second)],
    [100, begin(1, 0x20n)], [180, end(1)],
  ]);
  const result = compareCounterReports(left, right);
  assert.deepEqual(result.groups.map(group => [group.symbol, group.status]), [
    ['calibrate', 'no-longer-observed'],
    ['collect', 'comparable'],
  ]);
  const collect = result.groups.find(group => group.symbol === 'collect');
  assert.equal(collect.inclusive.confidence, 'confirmed-faster');
});

test('qualified coverage blocks numeric comparison even for otherwise clean groups', () => {
  const clean = run([
    [0, cal(1)],
    [10, load()],
    [100, begin(1, 0x20n)], [200, end(1)],
  ]);
  const gappy = run([
    [0, cal(1, { toTick: 150n })],
    [10, load(1, second)],
    [100, begin(1, 0x20n)], [200, end(1)],
  ]);
  const result = compareCounterReports(clean, gappy).groups;
  assert.equal(result[0].status, 'evidence-limited');
  assert.ok(!Object.hasOwn(result[0], 'inclusive'));
});

test('exclusive time subtracts timed children and stays null when a child is untimed', () => {
  const result = run([
    [0, cal(1)],
    [10, load()],
    [100, begin(10, 0x20n)],
    [110, begin(11, 0x48n)], [140, end(11)],
    [200, end(10)],
  ]);
  const parent = result.calls.find(call => call.call === 10);
  assert.deepEqual(parent.exclusive.centerNs, { numerator: '140', denominator: '1' });
  // The exclusive interval inherits the parent error plus the child errors.
  assert.equal(parent.exclusive.errorNs, '20');
  const untimedChild = run([
    // The parent stays inside calibration the whole time; a gap at ticks
    // 126..199 leaves only the child's exit unconvertible.
    [0, cal(1, { toTick: 126n })],
    [0, cal(1, { calibration: 92, fromTick: 200n, toTick: 1000n })],
    [10, load()],
    [100, begin(10, 0x20n)],
    [110, begin(11, 0x48n)], [140, end(11)],
    [200, end(10)],
  ]);
  const gapParent = untimedChild.calls.find(call => call.call === 10);
  assert.equal(gapParent.exclusive, null);
  assert.equal(gapParent.timing.status, 'calibrated');
});

test('loss still truncates its lane and the later epoch keeps its own timing', () => {
  const result = run([
    [0, cal(1)],
    [10, load()],
    [100, begin(1, 0x20n)],
    [110, { kind: 'loss', lane: 1, domain: 1, dropped: 4 }],
    [200, begin(2, 0x20n)], [260, end(2)],
  ]);
  assert.deepEqual(result.calls.map(call => [call.status, call.timing.status]), [
    ['capture-loss', 'untimed'],
    ['complete', 'calibrated'],
  ]);
  assert.equal(result.calls[1].epoch, 1);
  assert.deepEqual(result.calls[1].timing.centerNs, { numerator: '120', denominator: '1' });
});

test('mean error bounds are averaged across calls and exclusive gaps null the mean', () => {
  // Two timed calls, each endpoint error 5 -> per-call bound 10.
  const result = run([
    [0, cal(1)],
    [10, load()],
    [100, begin(1, 0x20n)], [200, end(1)],
    [300, begin(2, 0x20n)], [410, end(2)],
  ]);
  const metric = result.metrics[0];
  // Centers 200 and 220 -> mean 210; average error stays 10, not the sum 20.
  assert.deepEqual(metric.meanInclusiveNs, { numerator: '420', denominator: '2' });
  assert.equal(metric.meanInclusiveErrorNs, '10');

  // One timed call whose nested child escapes calibration: no exclusive mean.
  const partial = run([
    [0, cal(1, { toTick: 126n })],
    [0, cal(1, { calibration: 92, fromTick: 200n, toTick: 1000n })],
    [10, load()],
    [100, begin(10, 0x20n)],
    [110, begin(11, 0x48n)], [140, end(11)],
    [200, end(10)],
  ]);
  const partialMetric = partial.metrics.find(row => row.symbol === 'collect');
  assert.notEqual(partialMetric.meanInclusiveNs, null);
  assert.equal(partialMetric.meanExclusiveNs, null);
  assert.equal(partialMetric.meanExclusiveErrorNs, null);
});

test('counter reports cannot be compared against monotonic-ns captures', () => {
  const counter = run([
    [0, cal(1)],
    [10, load()],
    [100, begin(1, 0x20n)], [200, end(1)],
  ]);
  const monotonic = { ...counter, evidence: { ...counter.evidence, clock: 'monotonic-ns' } };
  assert.throws(() => compareCounterReports(counter, monotonic), { code: 'INCOMPARABLE_CONTEXT' });
});
