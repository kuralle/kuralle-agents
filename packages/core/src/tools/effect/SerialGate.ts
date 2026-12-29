/** Runs one task at a time, in the order they arrive. */
export class SerialGate {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(task: () => Promise<T>): Promise<T> {
    const prior = this.tail;
    let release!: () => void;
    this.tail = new Promise((resolve) => {
      release = resolve;
    });
    await prior;
    try {
      return await task();
    } finally {
      release();
    }
  }
}

/**
 * The gate for the calls a tool makes while it runs. A tool that holds a gate gives its calls a new
 * one: they take turns with each other, and do not wait for the tool that waits for them.
 */
export interface SerialScope {
  gate?: SerialGate;
  /** The tool finishes when the user interrupts, so the calls it makes must run too. */
  finishes?: boolean;
}
