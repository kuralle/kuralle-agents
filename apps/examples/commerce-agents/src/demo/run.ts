// Start one vertical's demo API:
//
//   bun src/demo/run.ts retail            # :8000
//   bun src/demo/run.ts travel            # :8001
//   bun src/demo/run.ts telecom           # :8002
//   bun src/demo/run.ts entertainment     # :8003
//   bun src/demo/run.ts retail --port 9000

import { DemoHost } from './host.js';
import { resolveDemoModels } from './model.js';
import { buildVertical, VERTICAL_NAMES, type VerticalName } from '../verticals/index.js';

const args = process.argv.slice(2);
const name = args[0] as VerticalName | undefined;
if (!name || !VERTICAL_NAMES.includes(name)) {
  console.error(`usage: bun src/demo/run.ts <${VERTICAL_NAMES.join('|')}> [--port N]`);
  process.exit(2);
}
const portFlag = args.indexOf('--port');
const models = resolveDemoModels();
const vertical = buildVertical(name, models);
const port = portFlag >= 0 ? Number(args[portFlag + 1]) : vertical.port;
const host = new DemoHost({ vertical, models });
await host.start();
Bun.serve({ port, fetch: host.app.fetch, idleTimeout: 255 });
console.log(`${vertical.title} demo API on http://localhost:${port} (models: ${models.provider} ${models.ids.shopping} / ${models.ids.merchant})`);
console.log('  storefront: POST /api/session, POST /api/chat    portal: POST /api/merchant/session, POST /api/merchant/chat');
