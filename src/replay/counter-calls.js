import { requireEvidence } from '../errors.js';
import { CalibrationTable } from './calibration.js';
import { CounterTimeline } from './counter-timeline.js';
import { addRational, rational, subtractRational } from './rationals.js';

const MAX_LANES = 2048;
const MAX_DEPTH = 512;

function timingFor(table, startEvent, endEvent) {
  const start = table.instantOf(startEvent.domain, startEvent.time);
  const end = table.instantOf(endEvent.domain, endEvent.time);
  const entry = describeInstant(startEvent.domain, startEvent.time, start);
  const exit = describeInstant(endEvent.domain, endEvent.time, end);
  if (!start || !end) {
    return {
      status: 'untimed',
      entry,
      exit,
      centerNs: null,
      errorNs: null,
      calibration: null,
      migrated: startEvent.domain !== endEvent.domain,
    };
  }
  const center = subtractRational(end.center, start.center);
  // Each endpoint carries its own absolute reading error; an elapsed interval
  // inherits the sum, including when migration crosses two counter domains.
  const errorNs = start.errorNs + end.errorNs;
  return {
    status: 'calibrated',
    entry,
    exit,
    centerNs: { numerator: center.num.toString(), denominator: center.den.toString() },
    errorNs: errorNs.toString(),
    calibration: [start.calibration, end.calibration],
    migrated: startEvent.domain !== endEvent.domain,
  };
}

function describeInstant(domain, tick, instant) {
  if (!instant) {
    return {
      domain,
      tick: tick.toString(),
      timeNs: null,
      errorNs: null,
      calibration: null,
      reason: 'out-of-calibration-range',
    };
  }
  return {
    domain,
    tick: tick.toString(),
    timeNs: { numerator: instant.center.num.toString(), denominator: instant.center.den.toString() },
    errorNs: instant.errorNs.toString(),
    calibration: instant.calibration,
    reason: null,
  };
}

class CounterLane {
  constructor(id) {
    this.id = id;
    this.stack = [];
    this.openIds = new Set();
    this.lostFrames = 0;
    this.epoch = 0;
  }

  begin(event, resolution) {
    const parent = this.stack.at(-1);
    const frame = {
      call: event.call,
      lane: event.lane,
      epoch: this.epoch,
      entrySeq: event.seq,
      startEvent: event,
      parentSeq: parent?.entrySeq ?? null,
      pc: '0x' + event.pc.toString(16),
      resolution,
      childrenCenter: rational(0n, 1n),
      childrenError: 0n,
      childrenUntimed: false,
    };
    this.stack.push(frame);
    this.openIds.add(event.call);
  }

  close(event, table) {
    const finished = this.stack.pop();
    this.openIds.delete(finished.call);
    const timing = timingFor(table, finished.startEvent, event);
    const parent = this.stack.at(-1);
    if (parent) {
      if (timing.status === 'calibrated') {
        parent.childrenCenter = addRational(
          parent.childrenCenter,
          rational(BigInt(timing.centerNs.numerator), BigInt(timing.centerNs.denominator)),
        );
        parent.childrenError += BigInt(timing.errorNs);
      } else {
        parent.childrenUntimed = true;
      }
    }
    return this.#result(finished, event.seq, event, timing, 'complete');
  }

  invalidate(event, reason) {
    const incomplete = this.stack.map(frame =>
      this.#result(frame, event.seq, event, null, reason),
    );
    this.stack.length = 0;
    this.openIds.clear();
    this.epoch += 1;
    return incomplete;
  }

  #result(frame, endSeq, endEvent, timing, status) {
    const result = {
      call: frame.call,
      lane: frame.lane,
      epoch: frame.epoch,
      entrySeq: frame.entrySeq,
      parentSeq: frame.parentSeq,
      endSeq,
      pc: frame.pc,
      resolution: frame.resolution,
      entryTick: frame.startEvent.time.toString(),
      exitTick: endEvent ? endEvent.time.toString() : null,
      entryDomain: frame.startEvent.domain,
      exitDomain: endEvent ? endEvent.domain : null,
      status,
      timing: timing ?? {
        status: 'untimed',
        entry: describeInstant(frame.startEvent.domain, frame.startEvent.time, null),
        exit: endEvent
          ? describeInstant(endEvent.domain, endEvent.time, null)
          : null,
        centerNs: null,
        errorNs: null,
        calibration: null,
        migrated: false,
      },
    };
    if (status === 'complete' && timing.status === 'calibrated') {
      const center = rational(BigInt(timing.centerNs.numerator), BigInt(timing.centerNs.denominator));
      const exclusiveCenter = subtractRational(center, frame.childrenCenter);
      // Exclusive time can only stay bounded when every direct child was timed.
      // Subtracting child intervals adds their error bounds to the parent's.
      const exclusive = frame.childrenUntimed ? null : {
        centerNs: {
          numerator: exclusiveCenter.num.toString(),
          denominator: exclusiveCenter.den.toString(),
        },
        errorNs: (BigInt(timing.errorNs) + frame.childrenError).toString(),
      };
      result.exclusive = exclusive;
    } else {
      result.exclusive = null;
    }
    return result;
  }
}

export class CounterReplay {
  #lanes = new Map();
  #diagnostics = [];
  #calls = [];
  calibrations = new CalibrationTable();

  constructor(artifacts) {
    this.maps = new CounterTimeline(artifacts, this.calibrations);
  }

  #lane(id) {
    let lane = this.#lanes.get(id);
    if (!lane) {
      requireEvidence(this.#lanes.size < MAX_LANES, 'LANE_LIMIT', 'Excess capture lanes', { lane: id });
      lane = new CounterLane(id);
      this.#lanes.set(id, lane);
    }
    return lane;
  }

  #diagnose(event, code, details = {}) {
    this.#diagnostics.push({ code, seq: event.seq, lane: event.lane, ...details });
  }

  #interrupt(lane, event, reason) {
    for (const call of lane.invalidate(event, reason)) this.#calls.push(call);
  }

  #enter(lane, event) {
    if (lane.openIds.has(event.call)) {
      this.#diagnose(event, 'duplicate-open-call', { call: event.call });
      this.#interrupt(lane, event, 'broken-stack');
    }
    requireEvidence(
      lane.stack.length < MAX_DEPTH, 'CALL_DEPTH', 'Excess open call depth',
      { seq: event.seq, lane: event.lane },
    );
    const resolution = this.maps.resolve(event, event.pc);
    if (resolution.status !== 'resolved') {
      const details = { pc: '0x' + event.pc.toString(16) };
      if (resolution.candidates) details.count = resolution.count;
      this.#diagnose(event, resolution.status, details);
    }
    lane.begin(event, resolution);
  }

  #exit(lane, event) {
    const current = lane.stack.at(-1);
    if (!current) {
      this.#diagnose(event, 'orphan-exit', { call: event.call });
      return;
    }
    if (current.call !== event.call) {
      this.#diagnose(event, 'mismatched-exit', { call: event.call, expected: current.call });
      this.#interrupt(lane, event, 'broken-stack');
      return;
    }
    const result = lane.close(event, this.calibrations);
    if (result.timing.status === 'untimed') {
      const reasons = [result.timing.entry, result.timing.exit]
        .filter(point => point && point.timeNs === null)
        .map(point => point.reason);
      this.#diagnose(event, 'untimed-call', {
        call: event.call,
        reasons: [...new Set(reasons)],
      });
    }
    this.#calls.push(result);
  }

  #loss(lane, event) {
    lane.lostFrames += event.dropped;
    this.#diagnose(event, 'reported-loss', { dropped: event.dropped });
    this.#interrupt(lane, event, 'capture-loss');
  }

  #unmap(event) {
    this.maps.applyUnload(event);
    for (const lane of this.#lanes.values()) {
      if (!lane.stack.some(frame => frame.resolution.instance === event.instance)) continue;
      const laneEvent = { ...event, lane: lane.id };
      this.#diagnose(laneEvent, 'unload-with-open-call', { instance: event.instance });
      this.#interrupt(lane, laneEvent, 'unloaded-during-call');
    }
  }

  accept(event) {
    if (event.kind === 'calibration') {
      this.calibrations.accept(event);
      return;
    }
    if (event.kind === 'map') {
      this.maps.applyLoad(event);
      return;
    }
    if (event.kind === 'unmap') {
      this.#unmap(event);
      return;
    }
    const lane = this.#lane(event.lane);
    switch (event.kind) {
      case 'enter':
        this.#enter(lane, event);
        break;
      case 'exit':
        this.#exit(lane, event);
        break;
      case 'loss':
        this.#loss(lane, event);
        break;
      default:
        throw new Error('Counter replay received an unknown event kind');
    }
  }

  finish(evidence) {
    const lastTicks = new Map((evidence.lastTicks ?? []).map(row => [row.domain, BigInt(row.tick)]));
    for (const lane of this.#lanes.values()) {
      if (lane.stack.length === 0) continue;
      const domain = lane.stack.at(-1).startEvent.domain;
      const event = {
        seq: evidence.events + 1,
        time: lastTicks.get(domain) ?? 0n,
        lane: lane.id,
        domain,
      };
      this.#diagnose(event, 'open-at-seal', { count: lane.stack.length });
      this.#interrupt(lane, event, 'open-at-seal');
    }
    return {
      evidence: { ...evidence },
      calibrations: this.calibrations.records(),
      mappings: this.maps.records(),
      calls: this.#calls.sort((left, right) => left.entrySeq - right.entrySeq),
      diagnostics: this.#diagnostics,
      lanes: [...this.#lanes.values()].sort((a, b) => a.id - b.id).map(lane => ({
        lane: lane.id,
        lossEpochs: lane.epoch,
        dropped: lane.lostFrames,
      })),
    };
  }
}
