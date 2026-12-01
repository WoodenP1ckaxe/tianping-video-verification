import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { AnalysisWorkerRunner } from '../src/services/analysis-worker.js';

test('CPU 密集分析不会阻塞主线程', {
  timeout: 10_000
}, async (t) => {
  const runner = new AnalysisWorkerRunner({
    workerUrl: new URL('./analysis-block-worker.js', import.meta.url)
  });
  t.after(() => runner.terminate());

  let ticks = 0;
  const ticker = setInterval(() => {
    ticks += 1;
  }, 20);
  t.after(() => clearInterval(ticker));

  const startedAt = performance.now();
  const analysisPromise = runner.run({ blockMs: 1_200 });
  const server = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/plain' });
    response.end('ok');
  });
  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  t.after(() => new Promise((resolvePromise) => server.close(resolvePromise)));
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/healthz`,
    { signal: AbortSignal.timeout(500) }
  );
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'ok');
  const analysisSettledEarly = await Promise.race([
    analysisPromise.then(() => true),
    new Promise((resolvePromise) => setTimeout(() => resolvePromise(false), 50))
  ]);
  assert.equal(analysisSettledEarly, false, 'HTTP 返回时工作线程应仍在执行耗时任务');
  const result = await analysisPromise;
  const elapsedMs = performance.now() - startedAt;
  clearInterval(ticker);

  assert.equal(result.blockedMs, 1_200);
  assert.ok(elapsedMs >= 1_100, `工作线程应实际执行耗时任务，实际 ${elapsedMs}ms`);
  assert.ok(ticks >= 20, `主线程定时器应持续运行，实际仅触发 ${ticks} 次`);
});

test('分析工作线程保留面向任务的错误信息', {
  timeout: 10_000
}, async () => {
  const runner = new AnalysisWorkerRunner();
  await assert.rejects(
    runner.run({
      filePath: join(import.meta.dirname, 'missing-analysis-worker-video.mp4'),
      config: {}
    }),
    (error) => {
      assert.equal(error.code, 'E_FILE_MISSING');
      assert.equal(error.httpStatus, 410);
      assert.match(error.message, /视频文件不存在/);
      return true;
    }
  );
});
