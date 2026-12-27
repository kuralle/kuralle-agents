/** Waits for `reached`, and fails instead of hanging the suite when it never comes true. */
export async function waitUntil(reached: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!reached()) {
    if (Date.now() > deadline) throw new Error('The awaited state was never reached');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}
