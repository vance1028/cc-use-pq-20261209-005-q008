import { requireEvidence } from '../errors.js';
import { rational } from './rationals.js';

const MAX_CALIBRATIONS = 4096;

// One field calibration reading for a counter domain. The reading claims a
// linear ns = tick * numNs / denTicks conversion only for ticks inside the
// half-open interval [fromTick, toTick), with an absolute error of errorNs ns.
export class CalibrationTable {
  #byDomain = new Map();

  accept(event) {
    const { domain, calibration: id, seq } = event;
    const location = { seq, domain, calibration: id };
    requireEvidence(
      event.fromTick < event.toTick && event.numNs > 0n && event.denTicks > 0n,
      'CALIBRATION', 'Calibration needs a nonempty tick range and a positive rate', location,
    );
    let entries = this.#byDomain.get(domain);
    if (!entries) {
      entries = [];
      this.#byDomain.set(domain, entries);
    }
    requireEvidence(
      entries.length < MAX_CALIBRATIONS, 'CALIBRATION_LIMIT', 'Too many calibration readings', location,
    );
    for (const prior of entries) {
      requireEvidence(
        prior.calibration !== id,
        'CALIBRATION_DUPLICATE', 'Calibration identifier repeats within a domain', location,
      );
      // Overlapping applicability ranges would leave the conversion ambiguous;
      // adjacent ranges (half-open) and gaps are allowed.
      requireEvidence(
        prior.toTick <= event.fromTick || event.toTick <= prior.fromTick,
        'CALIBRATION_OVERLAP', 'Calibration applicability ranges overlap', location,
      );
    }
    entries.push({
      calibration: id,
      fromTick: event.fromTick,
      toTick: event.toTick,
      rate: rational(event.numNs, event.denTicks),
      errorNs: event.errorNs,
      seq,
    });
    entries.sort((left, right) =>
      left.fromTick < right.fromTick ? -1 : left.fromTick > right.fromTick ? 1 : 0,
    );
  }

  // Returns the applicable reading, or null when none covers the tick. Missing
  // calibration is evidence, never an error: the caller keeps the call facts
  // and marks the timing as out of its calibration range.
  readingFor(domain, tick) {
    const entries = this.#byDomain.get(domain);
    if (!entries) return null;
    const match = entries.find(entry => tick >= entry.fromTick && tick < entry.toTick);
    return match ?? null;
  }

  // Convert one counter sample to a rational nanosecond center plus its
  // absolute error bound. Out-of-range or uncalibrated ticks resolve to null.
  instantOf(domain, tick) {
    const reading = this.readingFor(domain, tick);
    if (!reading) return null;
    const center = rational(tick * reading.rate.num, reading.rate.den);
    return {
      center,
      errorNs: reading.errorNs,
      calibration: reading.calibration,
      domain,
    };
  }

  records() {
    const rows = [];
    for (const [domain, entries] of this.#byDomain) {
      for (const entry of entries) {
        rows.push({
          domain,
          calibration: entry.calibration,
          fromTick: entry.fromTick.toString(),
          toTick: entry.toTick.toString(),
          rateNumeratorNs: entry.rate.num.toString(),
          rateDenominatorTicks: entry.rate.den.toString(),
          errorNs: entry.errorNs.toString(),
          seq: entry.seq,
        });
      }
    }
    return rows.sort((left, right) =>
      left.domain - right.domain || Number(BigInt(left.fromTick) - BigInt(right.fromTick)),
    );
  }
}
