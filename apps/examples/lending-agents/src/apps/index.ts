import type { AppModule } from '../platform/app.js';
import { postDue } from './post-due/index.js';
import { preDue } from './pre-due/index.js';
import { sales } from './sales/index.js';

export const apps: Record<AppModule['id'], AppModule> = { 'pre-due': preDue, 'post-due': postDue, sales };
