import { runWorkerLoop } from './runner.mjs';
try {
  await runWorkerLoop({ swarmId: process.argv[2], memberName: process.argv[3] });
} catch (error) {
  process.stderr.write(`bswarm worker: ${error.message}\n`);
  process.exitCode = 1;
}
