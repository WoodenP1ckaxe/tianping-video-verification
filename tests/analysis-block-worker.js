import { parentPort, workerData } from 'node:worker_threads';

const blockMs = Number(workerData?.context?.blockMs) || 750;
const until = performance.now() + blockMs;
while (performance.now() < until) {
  // Deliberately occupy this worker's event loop to verify main-thread isolation.
}

parentPort.postMessage({
  type: 'result',
  result: { blockedMs: blockMs }
});
