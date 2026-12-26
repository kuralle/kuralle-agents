import type { Conversations } from './conversations.js';
import type { OutreachWorker } from './outreach.js';

const IDLE_MS = 2_000;
const RECOVER_EVERY_MS = 30_000;

export interface Worker {
  /** Finishes the message in hand, then stops. */
  stop(): Promise<void>;
}

/** Sends due outreach, and finishes turns that a crashed process left behind. */
export function startWorker(options: { conversations: Conversations; outreach: OutreachWorker }): Worker {
  const { conversations, outreach } = options;
  const stopping = new AbortController();

  const outreachLoop = repeat(stopping.signal, 'outreach', async () => ((await outreach.runNext()) ? 0 : IDLE_MS));
  const recoveryLoop = repeat(stopping.signal, 'recovery', async () => {
    await conversations.recoverInterrupted();
    return RECOVER_EVERY_MS;
  });
  return {
    async stop() {
      stopping.abort();
      await Promise.all([outreachLoop, recoveryLoop]);
    },
  };
}

/** Runs `work` until stopped. It returns how long to wait before the next round. */
async function repeat(signal: AbortSignal, name: string, work: () => Promise<number>): Promise<void> {
  while (!signal.aborted) {
    let wait = IDLE_MS;
    try {
      wait = await work();
    } catch (error) {
      console.error(JSON.stringify({ event: `${name}_loop_failed`, error: String(error) }));
    }
    await pause(wait, signal);
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish);
  });
}
