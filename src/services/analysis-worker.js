import {
  Worker,
  isMainThread,
  parentPort,
  workerData
} from 'node:worker_threads';

function serializeError(error) {
  return {
    name: error?.name || 'Error',
    message: String(error?.message || error || '未知分析错误'),
    code: error?.code || null,
    status: error?.status || null,
    taskStatus: error?.taskStatus || null,
    statusLabel: error?.statusLabel || null,
    httpStatus: error?.httpStatus || null,
    details: error?.details ?? null,
    exposeDetails: error?.exposeDetails === true,
    stack: typeof error?.stack === 'string' ? error.stack : null
  };
}

function deserializeError(payload = {}) {
  const error = new Error(payload.message || '分析工作线程异常退出');
  error.name = payload.name || 'Error';
  if (payload.code) error.code = payload.code;
  if (payload.status) error.status = payload.status;
  if (payload.taskStatus) error.taskStatus = payload.taskStatus;
  if (payload.statusLabel) error.statusLabel = payload.statusLabel;
  if (payload.httpStatus) error.httpStatus = payload.httpStatus;
  if (payload.details !== null && payload.details !== undefined) error.details = payload.details;
  if (payload.exposeDetails) error.exposeDetails = true;
  if (payload.stack) error.stack = payload.stack;
  return error;
}

export class AnalysisWorkerRunner {
  constructor({ workerUrl = new URL(import.meta.url) } = {}) {
    this.workerUrl = workerUrl;
    this.worker = null;
  }

  run(context) {
    if (this.worker) {
      return Promise.reject(new Error('已有分析任务正在工作线程中运行'));
    }
    const worker = new Worker(this.workerUrl, {
      workerData: { context },
      name: 'tianping-analysis'
    });
    this.worker = worker;

    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      const release = () => {
        if (this.worker === worker) this.worker = null;
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        release();
        worker.removeAllListeners();
        void worker.terminate().catch(() => {});
        rejectPromise(error);
      };

      worker.once('message', (message) => {
        if (settled) return;
        settled = true;
        release();
        worker.removeAllListeners();
        void worker.terminate().catch(() => {});
        if (message?.type === 'result') {
          resolvePromise(message.result);
        } else if (message?.type === 'error') {
          rejectPromise(deserializeError(message.error));
        } else {
          rejectPromise(new Error('分析工作线程返回了无效响应'));
        }
      });
      worker.once('error', fail);
      worker.once('exit', (code) => {
        if (!settled) {
          fail(new Error(`分析工作线程未返回结果即退出（退出码 ${code}）`));
        }
      });
    });
  }

  async terminate() {
    const worker = this.worker;
    this.worker = null;
    if (worker) await worker.terminate();
  }
}

if (!isMainThread) {
  try {
    const { analyzeVideo } = await import('./analyzer.js');
    const result = await analyzeVideo(workerData.context);
    parentPort.postMessage({ type: 'result', result });
  } catch (error) {
    parentPort.postMessage({ type: 'error', error: serializeError(error) });
  }
}
