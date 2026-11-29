import { Worker } from 'node:worker_threads';

type CheckResult = { id: number } & ({ matches: boolean } | { error: string });
type PendingCheck = { resolve: (matches: boolean) => void; reject: (error: Error) => void };

let worker: Worker | undefined;
let nextId = 0;
const pending = new Map<number, PendingCheck>();

function getWorker(): Worker {
  if (worker) return worker;
  const thread = new Worker(require.resolve('./password-check.worker.cjs'), { env: {} });
  const reset = (error: Error) => {
    if (worker !== thread) return;
    worker = undefined;
    for (const check of pending.values()) check.reject(error);
    pending.clear();
  };
  thread.on('error', reset);
  thread.on('exit', (code) => reset(new Error(`Password worker exited (${code})`)));
  thread.on('message', (result: CheckResult) => {
    if (worker !== thread) return;
    const check = pending.get(result.id);
    if (!check) return;
    pending.delete(result.id);
    if (pending.size === 0) thread.unref();
    if ('error' in result) check.reject(new Error(result.error));
    else check.resolve(result.matches);
  });
  worker = thread;
  return thread;
}

// bcryptjs performs CPU work on the calling thread even through its async API.
// A shared worker keeps that work off the event loop that serves gate requests.
export function compareLoginPassword(password: string, hash: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const thread = getWorker();
    const id = nextId++;
    thread.postMessage({ id, password, hash });
    pending.set(id, { resolve, reject });
    thread.ref();
  });
}
