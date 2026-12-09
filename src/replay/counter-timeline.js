import { MAX_U64 } from '../capture/wire.js';
import { symbolsAt } from '../elf/image.js';
import { requireEvidence } from '../errors.js';
import { addressText } from './mappings.js';

const MAX_ACTIVE = 512;
const MAX_INSTANCES = 8192;
const MAX_CANDIDATES = 12;

// Ordering of two timed points: -1 / +1 when the evidence proves the order,
// 0 when clock uncertainty leaves both orders possible. Equal samples inside
// one domain are disambiguated by frame sequence (half-open lifetimes).
export function relationOf(left, right) {
  if (left.domain === right.domain) {
    if (left.tick < right.tick) return -1;
    if (left.tick > right.tick) return 1;
    if (left.seq < right.seq) return -1;
    if (left.seq > right.seq) return 1;
    return 0;
  }
  if (!left.instant || !right.instant) return 0;
  const leftValue = left.instant.center;
  const rightValue = right.instant.center;
  const leftError = left.instant.errorNs;
  const rightError = right.instant.errorNs;
  // Compare rational nanosecond intervals on a shared denominator so the
  // absolute ns error bounds stay in the same units as the centers.
  const commonDen = leftValue.den * rightValue.den;
  const leftCenterScaled = leftValue.num * rightValue.den;
  const rightCenterScaled = rightValue.num * leftValue.den;
  const leftErrorScaled = leftError * commonDen;
  const rightErrorScaled = rightError * commonDen;
  const leftLow = leftCenterScaled - leftErrorScaled;
  const leftHigh = leftCenterScaled + leftErrorScaled;
  const rightLow = rightCenterScaled - rightErrorScaled;
  const rightHigh = rightCenterScaled + rightErrorScaled;
  if (leftHigh < rightLow) return -1;
  if (leftLow > rightHigh) return 1;
  return 0;
}

export class CounterTimeline {
  #history = new Map();
  #order = [];

  constructor(artifacts, calibrations) {
    this.artifacts = artifacts;
    this.calibrations = calibrations;
  }

  #point(event) {
    const instant = this.calibrations.instantOf(event.domain, event.time);
    return {
      domain: event.domain,
      tick: event.time,
      seq: event.seq,
      instant,
    };
  }

  applyLoad(event) {
    const { instance, artifact: digest, bias, seq, domain } = event;
    const location = { instance, seq, domain };
    requireEvidence(!this.#history.has(instance), 'MAP_REUSE', 'Mapping identifier was previously used', location);
    requireEvidence(this.#history.size < MAX_INSTANCES, 'MAP_LIMIT', 'Excess mapping history', location);
    const artifact = this.artifacts.get(digest);
    requireEvidence(artifact, 'ARTIFACT_MISSING', 'Mapping has no verified ELF artifact', { ...location, artifact: digest });
    requireEvidence(
      artifact.image.type !== 'executable' || bias === 0n,
      'MAP_BIAS', 'A fixed-address executable needs a zero load bias', location,
    );
    const added = artifact.image.ranges.map(range => {
      const start = bias + range.start;
      const end = bias + range.end;
      requireEvidence(end <= MAX_U64 + 1n, 'MAP_RANGE', 'Relocated code exceeds the address space', location);
      return { start, end };
    });
    const load = this.#point(event);
    const uncertainWith = [];
    for (const prior of this.#order) {
      if (prior.unload) continue;
      const overlaps = prior.ranges.some(range =>
        added.some(next => next.start < range.end && range.start < next.end),
      );
      if (!overlaps) continue;
      // Same-domain tick order (and any cross-domain order the error bounds
      // prove) makes the overlap real; otherwise both builds stay candidates.
      requireEvidence(
        relationOf(prior.load, load) === 0,
        'MAP_OVERLAP', 'Two provably active executable ranges overlap', location,
      );
      uncertainWith.push(prior.instance);
      prior.uncertainWith.push(instance);
    }
    const record = {
      instance,
      digest,
      component: artifact.component,
      artifactSize: artifact.size,
      bias,
      loadSeq: seq,
      load,
      unload: null,
      ranges: added,
      uncertainWith,
    };
    if (uncertainWith.length === 0) {
      const active = this.#order.filter(row => !row.unload).length;
      requireEvidence(active < MAX_ACTIVE, 'MAP_LIMIT', 'Excess active mappings', location);
    }
    this.#history.set(instance, record);
    this.#order.push(record);
  }

  applyUnload(event) {
    const { instance, seq, domain } = event;
    const mapping = this.#history.get(instance);
    requireEvidence(mapping, 'MAP_UNKNOWN', 'Unloading a mapping that is not active', { instance, seq, domain });
    requireEvidence(!mapping.unload, 'MAP_REUSE', 'Mapping was already unloaded', { instance, seq, domain });
    mapping.unload = this.#point(event);
    mapping.unloadSeq = seq;
  }

  #definitelyOutside(point, mapping) {
    if (relationOf(mapping.load, point) > 0) return true;
    if (mapping.unload && relationOf(mapping.unload, point) <= 0) return true;
    return false;
  }

  #covers(pc, mapping) {
    return mapping.ranges.some(range => pc >= range.start && pc < range.end);
  }

  resolve(pointEvent, pc) {
    const point = this.#point(pointEvent);
    const covering = this.#order
      .filter(mapping => this.#covers(pc, mapping) && !this.#definitelyOutside(point, mapping));
    if (covering.length === 0) {
      return { status: 'unmapped' };
    }
    // A definite build needs the load strictly before the point and any unload
    // strictly after; relation 0 means clock uncertainty leaves both orders.
    const definite = covering.filter(mapping => relationOf(mapping.load, point) === -1
      && (!mapping.unload || relationOf(point, mapping.unload) === -1));
    if (definite.length === 1 && covering.length === 1) {
      return this.#identify(definite[0], pc, point);
    }
    return {
      status: 'mapping-time-ambiguous',
      candidates: covering.slice(0, MAX_CANDIDATES).map(mapping => this.#candidate(mapping, pc)),
      count: covering.length,
    };
  }

  #candidate(mapping, pc) {
    const offset = pc - mapping.bias;
    return {
      instance: mapping.instance,
      artifact: mapping.digest,
      component: mapping.component,
      offset: addressText(offset),
      loadDomain: mapping.load.domain,
      loadTick: mapping.load.tick.toString(),
      unloadDomain: mapping.unload?.domain ?? null,
      unloadTick: mapping.unload?.tick.toString() ?? null,
    };
  }

  #identify(mapping, pc, point) {
    const { artifact, bias } = { artifact: this.artifacts.get(mapping.digest), bias: mapping.bias };
    const offset = pc - bias;
    const candidates = symbolsAt(artifact.image, offset);
    const identity = {
      instance: mapping.instance,
      artifact: artifact.digest,
      component: artifact.component,
      offset: addressText(offset),
      timingDomain: point.domain,
    };
    const describe = ({ name, start, end }) => ({
      name,
      start: addressText(start),
      end: addressText(end),
    });
    if (candidates.length === 1) {
      return { ...identity, status: 'resolved', symbol: describe(candidates[0]) };
    }
    if (candidates.length === 0) return { ...identity, status: 'no-symbol' };
    return {
      ...identity,
      status: 'ambiguous',
      count: candidates.length,
      candidates: candidates.slice(0, MAX_CANDIDATES).map(describe),
    };
  }

  #clockText(point) {
    if (!point.instant) {
      return {
        domain: point.domain,
        tick: point.tick.toString(),
        timeNs: null,
        errorNs: null,
        calibration: null,
        reason: 'out-of-calibration-range',
      };
    }
    return {
      domain: point.domain,
      tick: point.tick.toString(),
      timeNs: {
        numerator: point.instant.center.num.toString(),
        denominator: point.instant.center.den.toString(),
      },
      errorNs: point.instant.errorNs.toString(),
      calibration: point.instant.calibration,
      reason: null,
    };
  }

  records() {
    return this.#order.map(mapping => ({
      instance: mapping.instance,
      digest: mapping.digest,
      component: mapping.component,
      artifactSize: mapping.artifactSize,
      bias: addressText(mapping.bias),
      loadSeq: mapping.loadSeq,
      unloadSeq: mapping.unloadSeq ?? null,
      load: this.#clockText(mapping.load),
      unload: mapping.unload ? this.#clockText(mapping.unload) : null,
      uncertainWith: [...mapping.uncertainWith].sort((left, right) => left - right),
      ranges: mapping.ranges.map(range => ({
        start: addressText(range.start),
        end: addressText(range.end),
      })),
    }));
  }
}
