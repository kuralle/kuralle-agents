import type { Pool } from 'pg';
import { z } from 'zod';
import type { Lesson } from './app.js';

const REFRESH_MS = 30_000;

export const lessonsSchema = z.array(z.object({ situation: z.string(), guidance: z.string() }));

export interface ActivePlaybook {
  lessons: () => readonly Lesson[];
  stop(): void;
}

export async function readActiveLessons(database: Pool): Promise<Lesson[]> {
  const active = await database.query<{ lessons: unknown }>(`SELECT lessons FROM playbooks WHERE status = 'active'`);
  return active.rows[0] ? lessonsSchema.parse(active.rows[0].lessons) : [];
}

/** Keeps the approved lessons in memory, so an approval or a rollback reaches every process without a deploy. */
export async function followActivePlaybook(database: Pool): Promise<ActivePlaybook> {
  let lessons = await readActiveLessons(database);
  const timer = setInterval(async () => {
    try {
      lessons = await readActiveLessons(database);
    } catch (error) {
      // The last approved lessons stay in use until the database answers again.
      console.error(JSON.stringify({ event: 'playbook_refresh_failed', error: String(error) }));
    }
  }, REFRESH_MS);
  timer.unref();
  return { lessons: () => lessons, stop: () => clearInterval(timer) };
}
