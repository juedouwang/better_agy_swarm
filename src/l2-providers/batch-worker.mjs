import { rmSync } from 'node:fs';
import path from 'node:path';
import { getSwarmDir } from '../l0-foundation/paths.mjs';
import { readJsonSafe } from '../l0-foundation/fs-atomic.mjs';
import { runBatchJob } from './batch-runner.mjs';

const [swarmId, jobId] = process.argv.slice(2);
const controller = new AbortController();
const abort = () => controller.abort();
process.once('SIGTERM', abort);
process.once('SIGINT', abort);
const lockDir = path.join(getSwarmDir(swarmId), 'jobs', jobId, '.scheduler-lock');
try {
  await runBatchJob({ swarmId, jobId, signal: controller.signal });
} catch (error) {
  process.stderr.write(`bswarm batch worker: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  const owner = readJsonSafe(path.join(lockDir, 'owner.json'));
  if (owner?.pid === process.pid) rmSync(lockDir, { recursive: true, force: true });
}
