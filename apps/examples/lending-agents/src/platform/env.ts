import { z } from 'zod';

const schema = z.object({
  APP: z.enum(['pre-due', 'post-due', 'sales']),
  /** `web` serves the API, `worker` sends due outreach, `all` does both in one process. */
  ROLE: z.enum(['web', 'worker', 'all']).default('all'),
  PORT: z.coerce.number().int().default(8080),
  DATABASE_URL: z.string().min(1),
  OPENAI_API_KEY: z.string().min(1),
  /** The token your backend sends to this service. */
  SERVICE_TOKEN: z.string().min(32),
  SYSTEMS_API_URL: z.url(),
  SYSTEMS_API_TOKEN: z.string().min(1),
});

export type Env = z.infer<typeof schema>;

export function readEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = schema.safeParse(source);
  if (!result.success) throw new Error(`Invalid configuration:\n${z.prettifyError(result.error)}`);
  return result.data;
}
