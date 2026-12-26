import { parseArgs } from 'node:util';
import { z } from 'zod';
import { apps } from '../apps/index.js';
import { openDatabase } from '../platform/database.js';
import { createAgentModel, createJudgeModel } from '../platform/models.js';
import { approve, listPlaybooks, reject, rollBack } from './decide.js';
import { proposeLessons } from './propose.js';
import { reviewConversations } from './review.js';

const USAGE = `Usage: learn <command>
  review [--quiet-minutes 60]      Score conversations that have gone quiet
  propose                          Write new lessons from the reviews and test them
  list                             Show every playbook
  approve <version> --by <name>
  reject <version> --by <name>
  rollback <version> --by <name>   Use 0 for no lessons`;

const env = z
  .object({
    APP: z.enum(['pre-due', 'post-due', 'sales']),
    DATABASE_URL: z.string().min(1),
    OPENAI_API_KEY: z.string().min(1),
    PARASAIL_API_KEY: z.string().min(1),
  })
  .parse(process.env);
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { by: { type: 'string' }, 'quiet-minutes': { type: 'string', default: '60' } },
});
const [command, versionText] = positionals;

const module = apps[env.APP];
const agentModel = createAgentModel(env.OPENAI_API_KEY);
const judgeModel = createJudgeModel(env.PARASAIL_API_KEY);
const database = await openDatabase(env.DATABASE_URL);

const decision = () => {
  const parsed = z.object({ version: z.coerce.number().int().min(0), by: z.string().min(1) }).safeParse({ version: versionText, by: values.by });
  if (!parsed.success) throw new Error(USAGE);
  return parsed.data;
};

try {
  switch (command) {
    case 'review': {
      const quietMinutes = z.coerce.number().int().min(0).parse(values['quiet-minutes']);
      console.log(`Reviewed ${await reviewConversations({ database, module, judgeModel, quietMinutes })} conversations.`);
      break;
    }
    case 'propose':
      console.log(JSON.stringify(await proposeLessons({ database, module, agentModel, judgeModel }), null, 2));
      break;
    case 'list':
      console.log(JSON.stringify(await listPlaybooks(database), null, 2));
      break;
    case 'approve': {
      const { version, by } = decision();
      await approve(database, version, by);
      console.log(`Version ${version} is active. Running services pick it up within 30 seconds.`);
      break;
    }
    case 'reject': {
      const { version, by } = decision();
      await reject(database, version, by);
      console.log(`Version ${version} is rejected.`);
      break;
    }
    case 'rollback': {
      const { version, by } = decision();
      await rollBack(database, version, by);
      console.log(version === 0 ? 'No lessons are active.' : `Version ${version} is active again.`);
      break;
    }
    default:
      throw new Error(USAGE);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await database.end();
}
