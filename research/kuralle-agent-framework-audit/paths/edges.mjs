import { runCase } from './cases.mjs';
for (const name of [
  'prompt-object',
  'prompt-async',
  'wake-empty',
  'dynamic-headless',
  'inline-headless',
]) {
  const start = performance.now();
  try {
    const row = await runCase(name, { model: 0, tool: 0, chunk: 0, store: 0 });
    console.log(
      JSON.stringify({
        name,
        ms: row.ms,
        issues: row.issues,
        errors: row.errors,
        timeline: row.timeline,
      }),
    );
  } catch (e) {
    console.log(JSON.stringify({ name, ms: performance.now() - start, error: e.message }));
  }
}
