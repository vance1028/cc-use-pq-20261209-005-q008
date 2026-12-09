import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeCapture, readCapture } from '../src/capture/reader.js';
import {
  COUNTER_VERSION, FRAME_BYTES, HEADER_BYTES, TAG_BYTES, frameTag, makeFrame, makeHeader,
} from '../src/capture/wire.js';
import { CalibrationTable } from '../src/replay/calibration.js';

const session = 'c0'.repeat(16);
const artifact = 'b3'.repeat(32);
const bias = 0x500000000000n;

const calibration = ({
  domain = 1, calibration = 9, fromTick = 0n, toTick = 10000n,
  numNs = 2n, denTicks = 1n, errorNs = 5n, seq = 1,
} = {}) => ({
  kind: 'calibration', time: 0n, lane: 0, domain, calibration,
  fromTick, toTick, numNs, denTicks, errorNs, seq,
});

const counterEvents = [
  calibration(),
  { kind: 'map', time: 100n, lane: 0, instance: 1, domain: 1, artifact, bias },
  { kind: 'enter', time: 110n, lane: 4, call: 7, domain: 1, pc: bias + 0x20n },
  // Migration: the exit is read on a different counter domain, out of any
  // global tick order but still monotonic within each domain.
  { kind: 'exit', time: 60n, lane: 4, call: 7, domain: 2 },
  { kind: 'unmap', time: 130n, lane: 0, instance: 1, domain: 1 },
];

test('counter captures keep every domain field and tolerate cross-domain order', async () => {
  const bytes = encodeCapture(session, counterEvents, COUNTER_VERSION);
  const record = [];
  const summary = await readCapture([bytes], {
    onHeader: header => record.push(header),
    onEvent: event => record.push(event),
  });
  assert.equal(record[0].clock, 'counter-local-v1');
  assert.equal(record[0].version, 2);
  assert.equal(record[1].kind, 'calibration');
  assert.deepEqual(record[3], {
    kind: 'enter', seq: 3, time: 110n, lane: 4, call: 7, domain: 1, pc: bias + 0x20n,
  });
  assert.equal(record[4].domain, 2);
  assert.equal(record[4].time, 60n);
  assert.deepEqual(summary.lastTicks, [
    { domain: 1, tick: '130' },
    { domain: 2, tick: '60' },
  ]);
  assert.equal(summary.captureSha256.length, 64);
});

test('monotonicity is enforced per counter domain and the seal has no domain', async () => {
  assert.throws(
    () => encodeCapture(session, [
      { kind: 'enter', time: 10n, lane: 1, call: 1, domain: 1, pc: bias },
      { kind: 'enter', time: 9n, lane: 2, call: 2, domain: 1, pc: bias },
    ], COUNTER_VERSION),
    { code: 'CLOCK' },
  );
  // The same reversal across two different domains is legitimate.
  const bytes = encodeCapture(session, [
    { kind: 'enter', time: 10n, lane: 1, call: 1, domain: 1, pc: bias },
    { kind: 'enter', time: 4n, lane: 2, call: 2, domain: 2, pc: bias },
  ], COUNTER_VERSION);
  const decoded = await readCapture([bytes]);
  assert.equal(decoded.events, 2);
});

test('v2 frames reject missing domains and bad calibration payloads', () => {
  assert.throws(
    () => makeFrame({ kind: 'enter', time: 1n, lane: 1, call: 1, pc: bias }, 1, COUNTER_VERSION),
    { code: 'ENCODE' },
  );
  assert.throws(
    () => makeFrame(
      calibration({ fromTick: 100n, toTick: 100n }), 1, COUNTER_VERSION,
    ),
    { code: 'ENCODE' },
  );
  assert.throws(
    () => makeFrame(
      calibration({ numNs: 0n }), 1, COUNTER_VERSION,
    ),
    { code: 'ENCODE' },
  );
});

test('a mutated v2 frame still fails its tag before reaching replay', async () => {
  const bytes = encodeCapture(session, counterEvents, COUNTER_VERSION);
  // The calibration frame occupies seq 1; tamper with its rate numerator.
  bytes[HEADER_BYTES + FRAME_BYTES + 24] ^= 0x01;
  await assert.rejects(readCapture([bytes]), { code: 'FRAME_DIGEST' });
});

test('nonzero reserved calibration bytes are rejected', async () => {
  const frame = makeFrame(calibration(), 1, COUNTER_VERSION);
  frame[FRAME_BYTES + 60] = 1;
  frameTag(frame.subarray(0, -TAG_BYTES)).copy(frame, frame.length - TAG_BYTES);
  const bytes = Buffer.concat([makeHeader(session, COUNTER_VERSION), frame]);
  await assert.rejects(readCapture([bytes]), { code: 'PAYLOAD' });
});

test('calibration table converts ticks with bounded error and tracks gaps', () => {
  const table = new CalibrationTable();
  table.accept(calibration({ fromTick: 0n, toTick: 100n, numNs: 3n, denTicks: 2n, errorNs: 4n }));
  table.accept(calibration({
    domain: 1, calibration: 10, fromTick: 200n, toTick: 300n,
    numNs: 1n, denTicks: 1n, errorNs: 2n,
  }));
  const inside = table.instantOf(1, 10n);
  assert.deepEqual(
    [inside.center.num, inside.center.den],
    [15n, 1n],
  );
  assert.equal(inside.errorNs, 4n);
  assert.equal(table.instantOf(1, 150n), null);
  assert.equal(table.instantOf(2, 10n), null);
  const later = table.instantOf(1, 250n);
  assert.equal(later.center.num, 250n);
  assert.equal(later.calibration, 10);
});

test('overlapping applicability ranges and duplicate readings are evidence errors', () => {
  const table = new CalibrationTable();
  table.accept(calibration({ fromTick: 0n, toTick: 100n }));
  assert.throws(
    () => table.accept(calibration({ calibration: 10, fromTick: 50n, toTick: 150n })),
    { code: 'CALIBRATION_OVERLAP' },
  );
  assert.throws(
    () => table.accept(calibration({ fromTick: 100n, toTick: 200n })),
    { code: 'CALIBRATION_DUPLICATE' },
  );
  // Adjacent half-open ranges are allowed.
  table.accept(calibration({ calibration: 11, fromTick: 100n, toTick: 200n }));
  assert.equal(table.records().length, 2);
});
