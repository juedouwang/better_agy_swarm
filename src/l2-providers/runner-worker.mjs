import { runWorkerLoop, runTranslatorLoop } from './runner.mjs';
try {
  if (process.argv[3] === '__translator__') {
    await runTranslatorLoop({ swarmId: process.argv[2], force: process.argv[4] === '--force' });
  } else {
    await runWorkerLoop({ swarmId: process.argv[2], memberName: process.argv[3] });
  }
} catch (error) {
  process.stderr.write(`bswarm worker: ${error.message}\n`);
  process.exitCode = 1;
}
