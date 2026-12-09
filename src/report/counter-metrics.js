import { requireEvidence } from '../errors.js';
import { addRational, rational } from '../replay/rationals.js';

function ordered(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function groupOrder(left, right) {
  return ordered(left.component, right.component)
    || ordered(left.symbol, right.symbol)
    || ordered(left.artifact, right.artifact)
    || ordered(BigInt(left.start), BigInt(right.start));
}

function newMetric(resolution) {
  const { artifact, component, symbol } = resolution;
  return {
    artifact,
    component,
    symbol: symbol.name,
    start: symbol.start,
    end: symbol.end,
    complete: 0,
    incomplete: 0,
    timed: 0,
    untimedComplete: 0,
    inclusiveSum: rational(0n, 1n),
    inclusiveError: 0n,
    exclusiveSum: rational(0n, 1n),
    exclusiveError: 0n,
    exclusiveTimed: 0,
    minimum: null,
    maximum: null,
  };
}

// Interval mean: center is the exact rational average; a mean inherits the
// average of the per-call absolute error bounds. Exclusive means are withheld
// when any timed call had an untimed child and therefore no exclusive bound.
function finalize(group) {
  const {
    inclusiveSum, inclusiveError, exclusiveSum, exclusiveError, exclusiveTimed,
    minimum, maximum, ...identity
  } = group;
  const timed = group.timed;
  if (timed === 0) {
    return {
      ...identity,
      meanInclusiveNs: null,
      meanInclusiveErrorNs: null,
      meanExclusiveNs: null,
      meanExclusiveErrorNs: null,
      minInclusiveNs: null,
      maxInclusiveNs: null,
    };
  }
  const exclusiveComplete = exclusiveTimed === timed;
  return {
    ...identity,
    meanInclusiveNs: {
      numerator: inclusiveSum.num.toString(),
      denominator: (inclusiveSum.den * BigInt(timed)).toString(),
    },
    meanInclusiveErrorNs: (inclusiveError / BigInt(timed)).toString(),
    meanExclusiveNs: exclusiveComplete ? {
      numerator: exclusiveSum.num.toString(),
      denominator: (exclusiveSum.den * BigInt(timed)).toString(),
    } : null,
    meanExclusiveErrorNs: exclusiveComplete
      ? (exclusiveError / BigInt(timed)).toString()
      : null,
    minInclusiveNs: minimum,
    maxInclusiveNs: maximum,
  };
}

function accumulate(group, call) {
  if (call.status !== 'complete') {
    group.incomplete += 1;
    return;
  }
  group.complete += 1;
  const timing = call.timing;
  if (timing.status !== 'calibrated') {
    group.untimedComplete += 1;
    return;
  }
  group.timed += 1;
  const center = rational(BigInt(timing.centerNs.numerator), BigInt(timing.centerNs.denominator));
  group.inclusiveSum = addRational(group.inclusiveSum, center);
  group.inclusiveError += BigInt(timing.errorNs);
  const centerText = timing.centerNs.numerator + '/' + timing.centerNs.denominator;
  if (group.minimum === null || centerText < group.minimum) group.minimum = centerText;
  if (group.maximum === null || centerText > group.maximum) group.maximum = centerText;
  if (call.exclusive) {
    const exclusive = rational(
      BigInt(call.exclusive.centerNs.numerator),
      BigInt(call.exclusive.centerNs.denominator),
    );
    group.exclusiveSum = addRational(group.exclusiveSum, exclusive);
    group.exclusiveError += BigInt(call.exclusive.errorNs);
    group.exclusiveTimed += 1;
  }
}

export function projectCounterMetrics(replay) {
  const groups = new Map();
  const counts = {
    calls: 0,
    complete: 0,
    incomplete: 0,
    unresolved: 0,
    unresolvedComplete: 0,
    untimedComplete: 0,
    migratedComplete: 0,
  };
  for (const call of replay.calls) {
    const resolution = call.resolution;
    counts.calls += 1;
    counts[call.status === 'complete' ? 'complete' : 'incomplete'] += 1;
    if (call.status === 'complete' && call.timing?.status === 'untimed') counts.untimedComplete += 1;
    if (call.status === 'complete' && call.timing?.migrated) counts.migratedComplete += 1;
    if (resolution.status !== 'resolved') {
      counts.unresolved += 1;
      if (call.status === 'complete') counts.unresolvedComplete += 1;
      continue;
    }
    const key = JSON.stringify([
      resolution.component,
      resolution.artifact,
      resolution.symbol.name,
      resolution.symbol.start,
      resolution.symbol.end,
    ]);
    let group = groups.get(key);
    if (!group) {
      group = newMetric(resolution);
      groups.set(key, group);
    }
    accumulate(group, call);
  }
  const metrics = [...groups.values()].sort(groupOrder).map(finalize);
  const notices = new Map();
  for (const diagnostic of replay.diagnostics) {
    notices.set(diagnostic.code, (notices.get(diagnostic.code) ?? 0) + 1);
  }
  // A counter capture is whole only when every complete call was timed and no
  // structural evidence problem remains; otherwise the gap stays visible.
  const state = notices.size === 0 && counts.untimedComplete === 0 ? 'complete' : 'qualified';
  return {
    ...replay,
    counts,
    coverage: {
      state,
      notices: [...notices].sort(([a], [b]) => ordered(a, b))
        .map(([code, count]) => ({ code, count })),
    },
    metrics,
  };
}

function byLogicalSymbol(metrics) {
  const bySymbol = new Map();
  for (const metric of metrics) {
    const key = JSON.stringify([metric.component, metric.symbol]);
    let candidates = bySymbol.get(key);
    if (!candidates) {
      candidates = [];
      bySymbol.set(key, candidates);
    }
    candidates.push(metric);
  }
  return bySymbol;
}

function meanDifference(before, after, centerField, errorField) {
  const baseMean = rational(
    BigInt(before[centerField].numerator),
    BigInt(before[centerField].denominator),
  );
  const afterMean = rational(
    BigInt(after[centerField].numerator),
    BigInt(after[centerField].denominator),
  );
  // afterMean - baseMean, normalized by a common denominator.
  const numerator = afterMean.num * baseMean.den - baseMean.num * afterMean.den;
  const denominator = afterMean.den * baseMean.den;
  const reduced = rational(numerator, denominator);
  // Uncertainty of a difference of means: each mean inherits its worst reading
  // error, so the difference inherits the sum of the two bounds.
  const error = BigInt(before[errorField]) + BigInt(after[errorField]);
  return {
    meanDelta: { numerator: reduced.num.toString(), denominator: reduced.den.toString() },
    errorNs: error.toString(),
  };
}

// A delta interval excludes zero only when the bound cannot reach it; that is
// the operator's confirmed-vs-clock-explained distinction.
function confidenceOf(delta, errorNs) {
  const bound = errorNs * BigInt(delta.denominator);
  const numerator = BigInt(delta.numerator);
  if (numerator > bound) return 'confirmed-slower';
  if (numerator < -bound) return 'confirmed-faster';
  return 'within-clock-uncertainty';
}

function compareCounterGroup(before, after, canCompare) {
  if (before.length > 1 || after.length > 1) return { status: 'ambiguous-identity' };
  if (!canCompare) return { status: 'evidence-limited' };
  if (!before.length) return { status: 'newly-observed' };
  if (!after.length) return { status: 'no-longer-observed' };
  if (before[0].timed === 0 || after[0].timed === 0
    || before[0].untimedComplete > 0 || after[0].untimedComplete > 0) {
    return { status: 'timing-limited' };
  }
  const inclusive = meanDifference(before[0], after[0], 'meanInclusiveNs', 'meanInclusiveErrorNs');
  const result = {
    status: 'comparable',
    inclusive: {
      ...inclusive,
      confidence: confidenceOf(inclusive.meanDelta, BigInt(inclusive.errorNs)),
    },
  };
  // Exclusive means may be withheld independently when a child was untimed.
  if (before[0].meanExclusiveNs && after[0].meanExclusiveNs) {
    const exclusive = meanDifference(before[0], after[0], 'meanExclusiveNs', 'meanExclusiveErrorNs');
    result.exclusive = {
      ...exclusive,
      confidence: confidenceOf(exclusive.meanDelta, BigInt(exclusive.errorNs)),
    };
  }
  return result;
}

export function compareCounterReports(baseline, candidate) {
  requireEvidence(
    baseline.workload === candidate.workload && baseline.evidence.clock === candidate.evidence.clock,
    'INCOMPARABLE_CONTEXT', 'Both capture reports need the same workload and clock contract',
  );
  const baseGroups = byLogicalSymbol(baseline.metrics);
  const candidateGroups = byLogicalSymbol(candidate.metrics);
  const keys = new Set([...baseGroups.keys(), ...candidateGroups.keys()]);
  const canCompare = baseline.coverage.state === 'complete' && candidate.coverage.state === 'complete';
  const groups = [...keys].sort(ordered).map(key => {
    const [component, symbol] = JSON.parse(key);
    const before = baseGroups.get(key) ?? [];
    const after = candidateGroups.get(key) ?? [];
    return { component, symbol, before, after, ...compareCounterGroup(before, after, canCompare) };
  });
  return {
    workload: baseline.workload,
    clock: baseline.evidence.clock,
    baseline: { session: baseline.evidence.session, coverage: baseline.coverage },
    candidate: { session: candidate.evidence.session, coverage: candidate.coverage },
    groups,
  };
}
