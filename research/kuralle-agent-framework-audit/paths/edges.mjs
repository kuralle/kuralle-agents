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
    if (row.issues.length || row.errors.length) process.exitCode = 1;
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
    process.exitCode = 1;
    console.log(JSON.stringify({ name, ms: performance.now() - start, error: e.message }));
  }
}
