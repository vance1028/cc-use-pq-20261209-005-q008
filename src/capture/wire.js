import { createHash } from 'node:crypto';
import { requireEvidence } from '../errors.js';

export const MAGIC = Buffer.from('CTRC01\r\n');
export const VERSION = 1;
export const COUNTER_VERSION = 2;
export const HEADER_BYTES = 40;
export const FRAME_BYTES = 24;
export const TAG_BYTES = 16;
export const MAX_PAYLOAD = 64;
export const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
export const MAX_EVENTS = 250_000;
export const MAX_U64 = (1n << 64n) - 1n;

export const SESSION_ID = /^[a-f0-9]{32}$/u;
export const SHA256 = /^[a-f0-9]{64}$/u;

export const CLOCK_CONTRACTS = new Map([
  [VERSION, 'monotonic-ns'],
  [COUNTER_VERSION, 'counter-local-v1'],
]);

// v1: a single shared monotonic nanosecond clock, timestamps carry no domain.
const DEFINITIONS_V1 = new Map([
  [1, { kind: 'map', bytes: 44, system: true }],
  [2, { kind: 'unmap', bytes: 4, system: true }],
  [3, { kind: 'enter', bytes: 12, system: false }],
  [4, { kind: 'exit', bytes: 4, system: false }],
  [5, { kind: 'loss', bytes: 4, system: false }],
  [255, { kind: 'seal', bytes: 36, system: true }],
]);

// v2: per-core local counters. Every timed frame names its counter domain and
// kind 6 carries the bounded calibration evidence that converts ticks to ns.
const DEFINITIONS_V2 = new Map([
  [1, { kind: 'map', bytes: 48, system: true }],
  [2, { kind: 'unmap', bytes: 8, system: true }],
  [3, { kind: 'enter', bytes: 16, system: false }],
  [4, { kind: 'exit', bytes: 8, system: false }],
  [5, { kind: 'loss', bytes: 8, system: false }],
  [6, { kind: 'calibration', bytes: 64, system: true }],
  [255, { kind: 'seal', bytes: 36, system: true }],
]);

const DEFINITIONS = new Map([...DEFINITIONS_V1, ...DEFINITIONS_V2]);

const KIND_IDS_V1 = new Map(
  Array.from(DEFINITIONS_V1, ([id, def]) => [def.kind, id]),
);
const KIND_IDS_V2 = new Map(
  Array.from(DEFINITIONS_V2, ([id, def]) => [def.kind, id]),
);

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function frameTag(bytes) {
  return createHash('sha256').update(bytes).digest().subarray(0, TAG_BYTES);
}

export function parseCaptureHeader(bytes) {
  requireEvidence(bytes.subarray(0, 8).equals(MAGIC), 'MAGIC', 'Invalid capture signature');
  const version = bytes.readUInt16LE(8);
  requireEvidence(CLOCK_CONTRACTS.has(version), 'VERSION', 'Unsupported capture version');
  requireEvidence(
    bytes.readUInt16LE(10) === 0 && bytes.readUInt32LE(12) === HEADER_BYTES
      && bytes.readBigUInt64LE(32) === 0n,
    'HEADER', 'Invalid capture header fields',
  );
  const session = bytes.subarray(16, 32).toString('hex');
  requireEvidence(session !== '0'.repeat(32), 'SESSION', 'Capture session must be nonzero');
  return { session, version, clock: CLOCK_CONTRACTS.get(version) };
}

export function parseFrameHeader(bytes, offset, version) {
  const length = bytes.readUInt32LE(0);
  const seq = bytes.readUInt32LE(4);
  const time = bytes.readBigUInt64LE(8);
  const lane = bytes.readUInt16LE(16);
  const table = version === COUNTER_VERSION ? DEFINITIONS_V2 : DEFINITIONS_V1;
  const def = table.get(bytes[18]);
  const location = { offset, seq };
  requireEvidence(
    bytes[19] === 0 && bytes.readUInt32LE(20) === 0,
    'FRAME_FLAGS', 'Reserved frame bits must be zero', location,
  );
  requireEvidence(def, 'KIND', 'Unknown capture frame kind', location);
  requireEvidence(
    length <= MAX_PAYLOAD && length === def.bytes,
    'FRAME_LENGTH', 'Unexpected payload size for frame kind', location,
  );
  requireEvidence(def.system === (lane === 0), 'LANE', 'Frame is on the wrong lane', location);
  return { length, seq, time, lane, kind: def.kind, offset };
}

export function parsePayload(frame, payload, version) {
  const { kind, seq, time, lane, offset } = frame;
  const event = { kind, seq, time, lane };
  const location = { offset, seq };
  const id = payload.readUInt32LE(0);
  if (kind === 'seal') {
    return { ...event, count: id, digest: payload.subarray(4).toString('hex') };
  }
  requireEvidence(id !== 0, 'PAYLOAD', 'Frame identifier or loss count must be nonzero', location);
  if (version === COUNTER_VERSION) return parseCounterPayload(event, payload);
  switch (kind) {
    case 'map':
      return {
        ...event,
        instance: id,
        artifact: payload.subarray(4, 36).toString('hex'),
        bias: payload.readBigUInt64LE(36),
      };
    case 'unmap':
      return { ...event, instance: id };
    case 'enter':
      return { ...event, call: id, pc: payload.readBigUInt64LE(4) };
    case 'exit':
      return { ...event, call: id };
    case 'loss':
      return { ...event, dropped: id };
    default:
      throw new Error('Frame kind was not validated');
  }
}

function parseCounterPayload(event, payload) {
  const domain = payload.readUInt32LE(4);
  if (event.kind !== 'calibration') {
    requireEvidence(domain !== 0, 'PAYLOAD', 'Counter frames must name a nonzero domain', event);
  }
  switch (event.kind) {
    case 'map':
      return {
        ...event,
        instance: payload.readUInt32LE(0),
        domain,
        artifact: payload.subarray(8, 40).toString('hex'),
        bias: payload.readBigUInt64LE(40),
      };
    case 'unmap':
      return { ...event, instance: payload.readUInt32LE(0), domain };
    case 'enter':
      return {
        ...event,
        call: payload.readUInt32LE(0),
        domain,
        pc: payload.readBigUInt64LE(8),
      };
    case 'exit':
      return { ...event, call: payload.readUInt32LE(0), domain };
    case 'loss':
      return { ...event, dropped: payload.readUInt32LE(0), domain };
    case 'calibration':
      requireEvidence(domain !== 0, 'PAYLOAD', 'Calibration needs a nonzero counter domain', event);
      requireEvidence(
        payload.subarray(48, 64).every(byte => byte === 0),
        'PAYLOAD', 'Reserved calibration bytes must be zero', event,
      );
      return {
        ...event,
        domain,
        calibration: payload.readUInt32LE(0),
        fromTick: payload.readBigUInt64LE(8),
        toTick: payload.readBigUInt64LE(16),
        numNs: payload.readBigUInt64LE(24),
        denTicks: payload.readBigUInt64LE(32),
        errorNs: payload.readBigUInt64LE(40),
        // The upper half of the 64-byte payload is reserved for future evidence.
      };
    default:
      throw new Error('Frame kind was not validated');
  }
}

export function makeHeader(session, version = VERSION) {
  requireEvidence(SESSION_ID.test(session) && session !== '0'.repeat(32), 'SESSION', 'Invalid capture session');
  requireEvidence(CLOCK_CONTRACTS.has(version), 'VERSION', 'Unsupported capture version');
  const bytes = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(bytes);
  bytes.writeUInt16LE(version, 8);
  bytes.writeUInt32LE(HEADER_BYTES, 12);
  Buffer.from(session, 'hex').copy(bytes, 16);
  return bytes;
}

function unsigned(value, max, label) {
  const valid = (typeof value === 'number' && Number.isSafeInteger(value))
    || typeof value === 'bigint';
  requireEvidence(
    valid && BigInt(value) >= 0n && BigInt(value) <= BigInt(max),
    'ENCODE', 'Out of range ' + label,
  );
  return value;
}

function positiveId(value, label) {
  const id = Number(unsigned(value, 0xffffffff, label));
  requireEvidence(id > 0, 'ENCODE', 'Expected a positive ' + label);
  return id;
}

function payloadForV1(event, kindId) {
  const payload = Buffer.alloc(DEFINITIONS_V1.get(kindId).bytes);
  switch (event.kind) {
    case 'map':
      payload.writeUInt32LE(positiveId(event.instance, 'mapping instance'));
      requireEvidence(SHA256.test(event.artifact), 'ENCODE', 'Expected artifact SHA-256');
      Buffer.from(event.artifact, 'hex').copy(payload, 4);
      payload.writeBigUInt64LE(BigInt(unsigned(event.bias, MAX_U64, 'load bias')), 36);
      break;
    case 'unmap':
      payload.writeUInt32LE(positiveId(event.instance, 'mapping instance'));
      break;
    case 'enter':
      payload.writeUInt32LE(positiveId(event.call, 'call identifier'));
      payload.writeBigUInt64LE(BigInt(unsigned(event.pc, MAX_U64, 'program counter')), 4);
      break;
    case 'exit':
      payload.writeUInt32LE(positiveId(event.call, 'call identifier'));
      break;
    case 'loss':
      payload.writeUInt32LE(positiveId(event.dropped, 'loss count'));
      break;
    case 'seal':
      payload.writeUInt32LE(event.count);
      Buffer.from(event.digest, 'hex').copy(payload, 4);
      break;
  }
  return payload;
}

function payloadForV2(event, kindId) {
  const payload = Buffer.alloc(DEFINITIONS_V2.get(kindId).bytes);
  const domain = event.kind === 'seal' ? 0 : positiveId(event.domain ?? 0, 'counter domain');
  switch (event.kind) {
    case 'map':
      payload.writeUInt32LE(positiveId(event.instance, 'mapping instance'));
      payload.writeUInt32LE(domain, 4);
      requireEvidence(SHA256.test(event.artifact), 'ENCODE', 'Expected artifact SHA-256');
      Buffer.from(event.artifact, 'hex').copy(payload, 8);
      payload.writeBigUInt64LE(BigInt(unsigned(event.bias, MAX_U64, 'load bias')), 40);
      break;
    case 'unmap':
      payload.writeUInt32LE(positiveId(event.instance, 'mapping instance'));
      payload.writeUInt32LE(domain, 4);
      break;
    case 'enter':
      payload.writeUInt32LE(positiveId(event.call, 'call identifier'));
      payload.writeUInt32LE(domain, 4);
      payload.writeBigUInt64LE(BigInt(unsigned(event.pc, MAX_U64, 'program counter')), 8);
      break;
    case 'exit':
      payload.writeUInt32LE(positiveId(event.call, 'call identifier'));
      payload.writeUInt32LE(domain, 4);
      break;
    case 'loss':
      payload.writeUInt32LE(positiveId(event.dropped, 'loss count'));
      payload.writeUInt32LE(domain, 4);
      break;
    case 'calibration': {
      const numNs = BigInt(unsigned(event.numNs, MAX_U64, 'calibration numerator'));
      const denTicks = BigInt(unsigned(event.denTicks, MAX_U64, 'calibration denominator'));
      const fromTick = BigInt(unsigned(event.fromTick, MAX_U64, 'calibration range start'));
      const toTick = BigInt(unsigned(event.toTick, MAX_U64, 'calibration range end'));
      const errorNs = BigInt(unsigned(event.errorNs, MAX_U64, 'calibration error bound'));
      requireEvidence(numNs > 0n && denTicks > 0n, 'ENCODE', 'Calibration rate must be positive');
      requireEvidence(fromTick < toTick, 'ENCODE', 'Calibration range must be a nonempty half-open interval');
      payload.writeUInt32LE(positiveId(event.calibration, 'calibration identifier'));
      payload.writeUInt32LE(domain, 4);
      payload.writeBigUInt64LE(fromTick, 8);
      payload.writeBigUInt64LE(toTick, 16);
      payload.writeBigUInt64LE(numNs, 24);
      payload.writeBigUInt64LE(denTicks, 32);
      payload.writeBigUInt64LE(errorNs, 40);
      break;
    }
    case 'seal':
      payload.writeUInt32LE(event.count);
      Buffer.from(event.digest, 'hex').copy(payload, 4);
      break;
  }
  return payload;
}

export function makeFrame(event, sequence, version = VERSION) {
  const table = version === COUNTER_VERSION ? DEFINITIONS_V2 : DEFINITIONS_V1;
  const kindId = version === COUNTER_VERSION ? KIND_IDS_V2.get(event.kind) : KIND_IDS_V1.get(event.kind);
  requireEvidence(kindId, 'ENCODE', 'Unknown kind in capture writer');
  const def = table.get(kindId);
  const lane = Number(unsigned(event.lane ?? 0, 0xffff, 'lane'));
  requireEvidence(def.system === (lane === 0), 'LANE', 'Frame is on the wrong lane');
  const time = BigInt(unsigned(event.time, MAX_U64, 'timestamp'));
  const payload = version === COUNTER_VERSION ? payloadForV2(event, kindId) : payloadForV1(event, kindId);
  const frame = Buffer.alloc(FRAME_BYTES + payload.length + TAG_BYTES);
  frame.writeUInt32LE(payload.length, 0);
  frame.writeUInt32LE(sequence, 4);
  frame.writeBigUInt64LE(time, 8);
  frame.writeUInt16LE(lane, 16);
  frame[18] = kindId;
  payload.copy(frame, FRAME_BYTES);
  const dataLength = FRAME_BYTES + payload.length;
  frameTag(frame.subarray(0, dataLength)).copy(frame, dataLength);
  return frame;
}
