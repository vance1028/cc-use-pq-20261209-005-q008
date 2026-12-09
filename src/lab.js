import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { readCapture } from './capture/reader.js';
import { COUNTER_VERSION, MAX_CAPTURE_BYTES } from './capture/wire.js';
import { COMPONENT, loadCatalog } from './elf/catalog.js';
import { requireEvidence } from './errors.js';
import { Replay } from './replay/calls.js';
import { CounterReplay } from './replay/counter-calls.js';
import { compareReports, projectMetrics } from './report/metrics.js';
import { compareCounterReports, projectCounterMetrics } from './report/counter-metrics.js';

export async function analyze({ capture, catalog, workload }) {
  requireEvidence(typeof workload === 'string' && COMPONENT.test(workload), 'WORKLOAD', 'Invalid workload identifier');
  const artifacts = await loadCatalog(catalog);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(capture, flags);
  let evidence;
  try {
    const info = await handle.stat();
    requireEvidence(info.isFile(), 'FILE_TYPE', 'Expected a regular local capture file');
    requireEvidence(info.size <= MAX_CAPTURE_BYTES, 'CAPTURE_SIZE', 'Capture exceeds its size limit');
    const counter = { replay: null };
    const replay = new Replay(artifacts);
    const chunks = handle.createReadStream({ autoClose: false });
    evidence = await readCapture(chunks, {
      onHeader: header => {
        if (header.version === COUNTER_VERSION) {
          counter.replay = new CounterReplay(artifacts);
        }
      },
      onEvent: event => (counter.replay ?? replay).accept(event),
    });
    requireEvidence(evidence.byteLength === info.size, 'FILE_CHANGED', 'Capture changed size during analysis');
    if (counter.replay) {
      return { workload, ...projectCounterMetrics(counter.replay.finish(evidence)) };
    }
    return { workload, ...projectMetrics(replay.finish(evidence)) };
  } finally {
    await handle.close();
  }
}

export async function ingest(archive, request) {
  const report = await analyze(request);
  const { counts, coverage } = report;
  return { ...await archive.store(report), counts, coverage };
}

export async function compare(archive, baseline, candidate) {
  const [left, right] = await Promise.all([archive.read(baseline), archive.read(candidate)]);
  const counter = left.report.evidence.clock === 'counter-local-v1';
  return {
    baselineDigest: left.digest,
    candidateDigest: right.digest,
    ...(counter
      ? compareCounterReports(left.report, right.report)
      : compareReports(left.report, right.report)),
  };
}
