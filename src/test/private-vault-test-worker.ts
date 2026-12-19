import { Worker as NodeWorker } from 'node:worker_threads';

/** Run the production worker and actual WASM behind a browser-shaped message API. */
export class CredentialWorker {
  static started = 0;
  static terminated = 0;
  onmessage?: (event: { data: unknown }) => void;
  onerror?: (event: { preventDefault: () => void }) => void;
  onmessageerror?: () => void;
  private readonly worker: NodeWorker;

  constructor(url: URL) {
    CredentialWorker.started++;
    this.worker = new NodeWorker(`
      const { parentPort, workerData } = require('node:worker_threads');
      globalThis.self = { postMessage: (data, transfer) => parentPort.postMessage(data, transfer) };
      import(workerData).then(() => parentPort.on('message', (data) => self.onmessage({ data })));
    `, { workerData: url.href, eval: true });
    this.worker.on('message', (data) => this.onmessage?.({ data }));
    this.worker.on('error', () => this.onerror?.({ preventDefault() {} }));
    this.worker.on('messageerror', () => this.onmessageerror?.());
  }

  postMessage(data: unknown, transfer: ArrayBuffer[]) {
    this.worker.postMessage(data, transfer);
  }

  terminate() {
    CredentialWorker.terminated++;
    void this.worker.terminate();
  }
}
