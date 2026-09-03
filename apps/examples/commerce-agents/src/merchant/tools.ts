// The merchant agent's tools, one handler each, over the shared executor frame. The Kuralle
// tools, the host's prefetch reads, the portal's approve and discard buttons, and the
// analysis delegate's reads all execute through `MerchantHandlers`, so a tool result is the
// same bytes on every path. A successful stage call also renders the change's preview card.

import type { AnyTool, ToolContext } from '@kuralle-agents/core';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import { clampLimit } from '../common/config.js';
import { truncateDisplay } from '../common/fencing.js';
import type { MemoryRuntime } from '../common/memory.js';
import { changeUpdateEvent, outcomeError, outcomeHeld, outcomeOk, progressEvent, uiEvent, type HostEvent, type ToolOutcome } from '../common/outcome.js';
import { runPresentation } from '../common/presentation.js';
import { defineCommerceTool, type ExecutorFrame } from '../common/tools.js';
import { compact } from '../shopping/types.js';
import {
  ANALYSIS_READ_TOOLS,
  ANALYSIS_TOOL,
  AnalysisFailed,
  RUN_ANALYSIS_DESCRIPTION,
  capAnalysisTable,
  deriveMetricsPayload,
  runAnalysisDelegate,
  runAnalysisInput,
  summarizeResultForModel,
} from './analysis.js';
import { ChangeNotApplicable, type MerchantBackend } from './backend.js';
import { GuardrailViolation } from './changes.js';
import { absentMerchantTools, stagesChanges, type MerchantAgentConfig } from './config.js';
import { MERCHANT_FENCE } from './fencing.js';
import {
  GUARDRAIL_GATE,
  STAGED_AND_SHOWN_NOTE,
  STAGED_NOTE,
  appliedConfirmation,
  applyGuardrailMessage,
  checkApplyChange,
  checkCampaignProvenance,
  checkDiscardChange,
  checkListingOptions,
  checkListingProvenance,
  checkListingRecordRead,
  checkPromotionDepth,
  guardrailBlockMessage,
  takeDiscardActorKind,
} from './gates.js';
import { PREVIEW_TOOL, merchantPresentationComponents, type MerchantComponent, type MerchantEnrichment } from './presentation.js';
import { alertRecord, listingDetailsPayload, pricingContextPayload, searchResultText } from './serialization.js';
import { merchantState } from './state.js';
import {
  campaignDraftSchema,
  emptyMerchantState,
  inventoryActionItemSchema,
  listingFiltersSchema,
  priceUpdateItemSchema,
  promotionDraftSchema,
  rememberAnalysis,
  rememberCampaigns,
  rememberChange,
  rememberListingRecord,
  rememberListings,
  rememberSeries,
  rememberSnapshot,
  type MerchantSessionContext,
  type MerchantSessionState,
  type StagedChange,
} from './types.js';

const STATUS_READER = 'the operator';
const NOTE_MAX_CHARS = 200;
const PROMOTION_TEXT_MAX_CHARS = 300;
const CAMPAIGN_TEXT_MAX_CHARS = 600;
export const DISPLAYED_TEXT = 'Displayed to the operator.';

export interface MerchantIdentity {
  merchantId: string;
  operator: string;
}

export interface MerchantCall {
  session: MerchantSessionContext;
  state: MerchantSessionState;
  emit?: (event: HostEvent) => void;
}

export interface MerchantDeps {
  backend: MerchantBackend;
  config: MerchantAgentConfig;
  memory: MemoryRuntime;
  identity: MerchantIdentity;
  /** The delegate's model; required when `enableAnalysis` is on. */
  analysisModel?: LanguageModel;
  extensions?: readonly MerchantComponent[];
  domainError?: (error: unknown) => ToolOutcome | null;
  timezone?: string;
}

export const OPERATOR_KEY = '__commerce_operator';

function chipsAloneCases(config: MerchantAgentConfig): string {
  let cases = 'a clarifying question, a listing read-back';
  if (stagesChanges(config)) {
    cases = `a guardrail explanation, ${cases}`;
    if (config.stageShowsPreview) cases += ', the sentence after a staging';
  }
  return cases;
}

export class MerchantHandlers {
  readonly frame: ExecutorFrame;
  readonly components: readonly MerchantComponent[];
  private readonly byName = new Map<string, MerchantComponent>();

  constructor(readonly deps: MerchantDeps) {
    const absent = absentMerchantTools(deps.config);
    const builtins = merchantPresentationComponents(deps.config, chipsAloneCases(deps.config)).filter((c) => !absent.has(c.name));
    const names = new Set(builtins.map((c) => c.name));
    for (const extension of deps.extensions ?? []) {
      if (names.has(extension.name)) throw new Error(`presentation extension '${extension.name}' collides with a built-in tool`);
      names.add(extension.name);
    }
    if (deps.config.enableAnalysis && !deps.analysisModel) throw new Error('enableAnalysis needs an analysisModel');
    this.components = [...builtins, ...(deps.extensions ?? [])];
    for (const c of this.components) this.byName.set(c.name, c);
    this.frame = {
      fence: MERCHANT_FENCE,
      unavailableText: (name) => `${name} is temporarily unavailable. Work with what you already have or let the operator know.`,
      domainError: (error) => this.domainError(error),
    };
  }

  callOf(ctx: ToolContext): MerchantCall {
    const operator = ctx.session.workingMemory[OPERATOR_KEY];
    return {
      session: {
        sessionId: ctx.session.id,
        merchantId: ctx.session.userId ?? this.deps.identity.merchantId,
        operator: typeof operator === 'string' ? operator : this.deps.identity.operator,
        now: new Date(),
        timezone: this.deps.timezone,
      },
      state: merchantState(ctx.session),
      emit: (event) => ctx.emit({ channel: 'internal', type: 'custom', payload: { name: event.name, data: event.data } }),
    };
  }

  domainError(error: unknown): ToolOutcome | null {
    const mapped = this.deps.domainError?.(error);
    if (mapped) return mapped;
    if (error instanceof GuardrailViolation) return outcomeHeld(GUARDRAIL_GATE, guardrailBlockMessage(error.violations));
    if (error instanceof ChangeNotApplicable) return outcomeError(MERCHANT_FENCE.sanitizeText(error.message, 300));
    return null;
  }

  async execute(name: string, call: MerchantCall, input: Record<string, unknown>): Promise<ToolOutcome> {
    try {
      return await this.dispatch(name, call, input);
    } catch (error) {
      const mapped = this.domainError(error);
      if (mapped) return mapped;
      console.warn(`[commerce] tool ${name} failed and is reported as unavailable:`, error);
      return outcomeError(this.frame.unavailableText(name));
    }
  }

  private async dispatch(name: string, call: MerchantCall, input: Record<string, unknown>): Promise<ToolOutcome> {
    const component = this.byName.get(name);
    if (component) return this.present(component, call, input);
    const { backend } = this.deps;
    switch (name) {
      case 'get_business_snapshot': {
        const snapshot = await backend.getBusinessSnapshot(call.session, this.sanitize(input.period, 60) || undefined);
        rememberSnapshot(call.state, snapshot);
        return this.fenced(compact({ ...snapshot }));
      }
      case 'query_metrics': {
        const series = await backend.queryMetrics(
          call.session,
          this.sanitize(input.metric, 60),
          this.sanitize(input.period, 60) || undefined,
          String(input.granularity ?? 'day'),
          this.sanitize(input.segment, 80) || undefined,
        );
        rememberSeries(call.state, series);
        return this.fenced(compact({ ...series }));
      }
      case 'get_campaign_performance': {
        const campaigns = await backend.getCampaignPerformance(call.session, String(input.campaign_id ?? '') || undefined);
        rememberCampaigns(call.state, campaigns);
        return this.fenced(campaigns.length ? campaigns.map((c) => compact({ ...c })) : { note: 'No campaigns found.' });
      }
      case 'search_listings': {
        const query = this.sanitize(input.query, 300);
        const parsed = input.filters ? listingFiltersSchema.safeParse(input.filters) : null;
        if (parsed && !parsed.success) return outcomeError(`search_listings arguments were invalid — filters: ${parsed.error.issues.map((i) => i.message).join('; ')}. Adjust and call it again.`);
        const limit = clampLimit(input.limit, this.deps.config.maxSearchResults, this.deps.config.maxSearchResults);
        const listings = await backend.searchListings(call.session, query, parsed?.data, limit);
        rememberListings(call.state, listings);
        return outcomeOk(searchResultText(query, listings, this.deps.config.maxFencedChars));
      }
      case 'get_listing': {
        const listingId = String(input.listing_id ?? '');
        const details = await backend.getListing(call.session, listingId);
        if (!details) return outcomeError(`No listing with id ${listingId}.`);
        rememberListingRecord(call.state, details);
        return this.fenced(listingDetailsPayload(details));
      }
      case 'get_inventory_alerts': {
        const alerts = await backend.getInventoryAlerts(call.session);
        return this.fenced(alerts.length ? alerts.map(alertRecord) : { note: 'No inventory alerts right now.' });
      }
      case 'get_order_issues': {
        const issues = await backend.getOrderIssues(call.session);
        return this.fenced(issues.length ? issues.map((i) => compact({ ...i })) : { note: 'No open order issues.' });
      }
      case 'get_pricing_context': {
        const listingId = String(input.listing_id ?? '');
        const context = await backend.getPricingContext(call.session, listingId);
        if (!context) return outcomeError(`No pricing context for listing ${listingId}.`);
        return this.fenced(pricingContextPayload(context));
      }
      case 'get_pending_changes': {
        const pending = await backend.getPendingChanges(call.session);
        for (const change of pending) rememberChange(call.state, change);
        return this.fenced(pending.length ? pending.map((c) => compact({ ...c })) : { note: 'Nothing is waiting for approval.' });
      }
      case 'stage_listing_update':
        return this.stageListingUpdate(call, input);
      case 'stage_price_update':
        return this.stagePriceUpdate(call, input);
      case 'stage_inventory_action':
        return this.stageInventoryAction(call, input);
      case 'stage_promotion':
        return this.stagePromotion(call, input);
      case 'stage_campaign':
        return this.stageCampaign(call, input);
      case 'apply_change':
        return this.applyChange(call, String(input.change_id ?? ''));
      case 'discard_change':
        return this.discardChange(call, String(input.change_id ?? ''));
      case 'save_memory':
        return this.deps.memory.save(call.session.merchantId, call.session.sessionId, input);
      case 'recall_memories':
        return this.deps.memory.recall(call.session.merchantId, input);
      case ANALYSIS_TOOL:
        return this.runAnalysis(call, input);
      default:
        return outcomeError(`Unknown tool: ${name}`);
    }
  }

  private sanitize(value: unknown, maxChars: number | null): string {
    return MERCHANT_FENCE.sanitizeText(String(value ?? ''), maxChars);
  }

  private fenced(payload: unknown, events: HostEvent[] = []): ToolOutcome {
    return outcomeOk(MERCHANT_FENCE.fencePayload(payload, this.deps.config.maxFencedChars), events);
  }

  private note(input: Record<string, unknown>): string | undefined {
    const note = truncateDisplay(this.sanitize(input.note, null), NOTE_MAX_CHARS);
    return note || undefined;
  }

  private sanitizedDraft(input: Record<string, unknown>, maxChars: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) out[key] = typeof value === 'string' ? this.sanitize(value, maxChars) : value;
    return out;
  }

  present(component: MerchantComponent, call: MerchantCall, input: unknown): Promise<ToolOutcome> {
    const context: MerchantEnrichment = {
      backend: this.deps.backend,
      config: this.deps.config,
      session: call.session,
      state: call.state,
      notes: [],
    };
    return runPresentation(component, input, context, DISPLAYED_TEXT);
  }

  /** The staged record for the model and the `change_update` for the host; with
   *  `stageShowsPreview` on, also the preview card, produced by the same runner and enrichment
   *  present_change_preview uses. */
  private async staged(call: MerchantCall, change: StagedChange): Promise<ToolOutcome> {
    rememberChange(call.state, change);
    const events: HostEvent[] = [changeUpdateEvent(compact({ ...change }))];
    let note = STAGED_NOTE;
    const preview = this.byName.get(PREVIEW_TOOL);
    if (this.deps.config.stageShowsPreview && preview) {
      const shown = await this.present(preview, call, { change_id: change.change_id });
      if (!shown.status) {
        events.push(...(shown.events ?? []));
        note = STAGED_AND_SHOWN_NOTE;
      }
    }
    return this.fenced({ staged: compact({ ...change }), note }, events);
  }

  private parseItems<T>(schema: z.ZodType<T>, raw: unknown): T[] | ToolOutcome {
    const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? safeJsonArray(raw) : [];
    const items: T[] = [];
    for (const entry of list) {
      const parsed = schema.safeParse(entry);
      if (!parsed.success) return outcomeError(`items were invalid — ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}. Adjust and call it again.`);
      items.push(parsed.data);
    }
    return items;
  }

  async stageListingUpdate(call: MerchantCall, input: Record<string, unknown>): Promise<ToolOutcome> {
    const listingId = String(input.listing_id ?? '');
    const held = checkListingProvenance(call.state, [listingId]) ?? checkListingRecordRead(call.state, listingId);
    if (held) return held;
    const rawFields = input.fields;
    const fields = (rawFields && typeof rawFields === 'object' ? rawFields : typeof rawFields === 'string' ? safeJsonObject(rawFields) : {}) as Record<string, unknown>;
    if (!Object.keys(fields).length) return outcomeError('No fields to change.');
    const cap = this.deps.config.maxListingFieldChars;
    for (const [name, value] of Object.entries(fields)) {
      if (typeof value === 'string' && value.length > cap) {
        return outcomeError(`'${name}' is ${value.length} characters; the limit per listing field is ${cap}. Shorten it and stage the update again.`);
      }
    }
    const cleaned: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(fields)) cleaned[String(name)] = typeof value === 'string' ? this.sanitize(value, cap) : value;
    const change = await this.deps.backend.stageListingUpdate(call.session, listingId, cleaned, this.note(input));
    return this.staged(call, change);
  }

  async stagePriceUpdate(call: MerchantCall, input: Record<string, unknown>): Promise<ToolOutcome> {
    const items = this.parseItems(priceUpdateItemSchema, input.items);
    if (!Array.isArray(items)) return items;
    if (!items.length) return outcomeError('No price changes to stage.');
    const ids = items.map((i) => i.listing_id);
    const held = checkListingProvenance(call.state, ids) ?? checkListingOptions(call.state, ids, 'priced');
    if (held) return held;
    return this.staged(call, await this.deps.backend.stagePriceUpdate(call.session, items, this.note(input)));
  }

  async stageInventoryAction(call: MerchantCall, input: Record<string, unknown>): Promise<ToolOutcome> {
    const items = this.parseItems(inventoryActionItemSchema, input.items);
    if (!Array.isArray(items)) return items;
    if (!items.length) return outcomeError('No inventory actions to stage.');
    const restocked = items.filter((i) => i.action === 'restock').map((i) => i.listing_id);
    const held =
      checkListingProvenance(
        call.state,
        items.map((i) => i.listing_id),
      ) ?? checkListingOptions(call.state, restocked, 'restocked');
    if (held) return held;
    return this.staged(call, await this.deps.backend.stageInventoryAction(call.session, items, this.note(input)));
  }

  async stagePromotion(call: MerchantCall, input: Record<string, unknown>): Promise<ToolOutcome> {
    const parsed = promotionDraftSchema.safeParse(this.sanitizedDraft(input, PROMOTION_TEXT_MAX_CHARS));
    if (!parsed.success) return outcomeError(`stage_promotion arguments were invalid — ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}. Adjust and call it again.`);
    const promotion = parsed.data;
    if (promotion.discount_pct === 0) return outcomeError('A promotion needs a non-zero rate move.');
    const held = checkPromotionDepth(promotion, this.deps.config) ?? checkListingProvenance(call.state, promotion.listing_ids);
    if (held) return held;
    return this.staged(call, await this.deps.backend.stagePromotion(call.session, promotion));
  }

  async stageCampaign(call: MerchantCall, input: Record<string, unknown>): Promise<ToolOutcome> {
    const parsed = campaignDraftSchema.safeParse(this.sanitizedDraft(input, CAMPAIGN_TEXT_MAX_CHARS));
    if (!parsed.success) return outcomeError(`stage_campaign arguments were invalid — ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}. Adjust and call it again.`);
    const held = checkCampaignProvenance(call.state, parsed.data.campaign_id);
    if (held) return held;
    return this.staged(call, await this.deps.backend.stageCampaign(call.session, parsed.data));
  }

  async applyChange(call: MerchantCall, changeId: string): Promise<ToolOutcome> {
    const held = checkApplyChange(call.state, this.deps.config, changeId);
    if (held) return held;
    let applied: StagedChange;
    try {
      applied = await this.deps.backend.applyChange(call.session, changeId);
    } catch (error) {
      if (error instanceof GuardrailViolation) return outcomeHeld(GUARDRAIL_GATE, applyGuardrailMessage(error.violations));
      throw error;
    }
    rememberChange(call.state, applied);
    return outcomeOk(appliedConfirmation(changeId, applied.kind, call.session.operator), [changeUpdateEvent(compact({ ...applied }))]);
  }

  async discardChange(call: MerchantCall, changeId: string): Promise<ToolOutcome> {
    const held = checkDiscardChange(call.state, changeId);
    if (held) return held;
    const discarded = await this.deps.backend.discardChange(call.session, changeId, takeDiscardActorKind(call.state, changeId));
    rememberChange(call.state, discarded);
    return outcomeOk(`Discarded ${changeId}.`, [changeUpdateEvent(compact({ ...discarded }))]);
  }

  /** The delegate's reads run against a throwaway state, so nothing enters the session's provenance. */
  async readForDelegate(name: (typeof ANALYSIS_READ_TOOLS)[number], session: MerchantSessionContext, input: Record<string, unknown>): Promise<string> {
    const outcome = await this.execute(name, { session, state: emptyMerchantState() }, input);
    return outcome.text;
  }

  async runAnalysis(call: MerchantCall, input: Record<string, unknown>): Promise<ToolOutcome> {
    const { config, backend } = this.deps;
    const count = call.state.delegate_calls_this_turn ?? 0;
    if (count >= config.maxDelegateCallsPerTurn) {
      return outcomeError(`${ANALYSIS_TOOL} already ran ${count} times this turn — reuse the analysis result above, or tell the operator a fresh run needs a new message.`);
    }
    call.state.delegate_calls_this_turn = count + 1;
    const parsed = runAnalysisInput.safeParse(input);
    if (!parsed.success) return outcomeError(`run_analysis arguments were invalid — ${parsed.error.issues.map((i) => i.message).join('; ')}. Adjust and call it again.`);
    call.emit?.(progressEvent('starting', ANALYSIS_TOOL));
    const schemaNote = backend.getAnalysisSchema ? await backend.getAnalysisSchema(call.session) : null;
    const query = backend.executeAnalysisQuery
      ? async (sql: string) => {
          try {
            const table = await Promise.race([
              backend.executeAnalysisQuery!(call.session, sql),
              new Promise<never>((_, reject) => setTimeout(() => reject(new Error('query timed out')), config.analysisQueryTimeoutMs)),
            ]);
            if (!table) return 'SQL analysis is not supported by this store.';
            return MERCHANT_FENCE.fencePayload(compact({ ...capAnalysisTable(table, config) }), config.maxFencedChars);
          } catch (error) {
            return `query failed: ${MERCHANT_FENCE.sanitizeText(error instanceof Error ? error.message : String(error), 300)}`;
          }
        }
      : undefined;
    try {
      const result = await runAnalysisDelegate(
        {
          config,
          model: this.deps.analysisModel!,
          read: (name, readInput) => this.readForDelegate(name, call.session, readInput),
          query,
          schemaNote,
          progress: (message) => call.emit?.(progressEvent(truncateDisplay(message, 140), ANALYSIS_TOOL)),
        },
        parsed.data,
      );
      rememberAnalysis(call.state, result);
      return this.fenced(summarizeResultForModel(result), [uiEvent('metrics', deriveMetricsPayload(result))]);
    } catch (error) {
      if (error instanceof AnalysisFailed) return outcomeError(`${ANALYSIS_TOOL} could not complete: ${truncateDisplay(error.message, 400)}`);
      throw error;
    }
  }
}

function safeJsonArray(text: string): unknown[] {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function safeJsonObject(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const listingId = (role = 'listing_id that search_listings or get_listing returned this session.') => z.string().describe(role);
const changeId = () => z.string().describe('change_id staged this conversation or listed by get_pending_changes.');
const note = (what: string) => z.string().max(NOTE_MAX_CHARS).describe(what).optional();

export function buildMerchantTools(handlers: MerchantHandlers): Record<string, AnyTool> {
  const { config } = handlers.deps;
  const absent = absentMerchantTools(config);
  const tools: Record<string, AnyTool> = {};
  const define = <Shape extends z.ZodRawShape>(spec: {
    name: string;
    description: string;
    input: z.ZodObject<Shape>;
    parallelSafe?: boolean;
    needsApproval?: boolean;
  }) => {
    if (absent.has(spec.name)) return;
    tools[spec.name] = defineCommerceTool(
      handlers.frame,
      { ...spec, run: (args, ctx) => handlers.execute(spec.name, handlers.callOf(ctx), args as Record<string, unknown>) },
      STATUS_READER,
    );
  };

  define({
    name: 'get_business_snapshot',
    description:
      'Headline figures for a period: sales, orders, traffic, conversion, average order value, the change against the prior period, and alert counts. Call it first for any question about how the business is doing.',
    input: z.object({ period: z.string().describe('Reporting period, e.g. last_7_days, last_30_days, or an ISO range.').optional() }),
    parallelSafe: true,
  });
  define({
    name: 'query_metrics',
    description:
      'One metric over time, optionally narrowed to a segment (a category, a listing, a channel). Use after the snapshot for a trend, a breakdown, a comparable, or the explanation of a movement.',
    input: z.object({
      metric: z.string().describe('Metric name as the snapshot or a series spells it.'),
      period: z.string().describe('Reporting period, as for the snapshot; its default when omitted.').optional(),
      granularity: z.enum(['day', 'week', 'month']).describe('Bucket size for the series; day when omitted.').optional(),
      segment: z.string().describe('Segment to narrow to; omit for the whole operation.').optional(),
    }),
    parallelSafe: true,
  });
  define({
    name: 'get_campaign_performance',
    description: 'Campaigns with budget, spend, revenue, and status; all of them, or one by campaign_id. Use before judging or changing any campaign.',
    input: z.object({ campaign_id: z.string().describe('One campaign to return; omit for all.').optional() }),
    parallelSafe: true,
  });
  define({
    name: 'search_listings',
    description:
      'Search the listings; returns id, title, status, price, stock, and the content-quality flag. Use a specific query to find something, or an empty query with filters to sweep the whole catalog for an audit.',
    input: z.object({
      query: z.string().describe('Text to match, or "" to browse everything.'),
      filters: listingFiltersSchema.optional(),
      limit: z.number().int().min(1).max(config.maxSearchResults).describe('Maximum rows to return.').optional(),
    }),
    parallelSafe: true,
  });
  define({
    name: 'get_listing',
    description:
      'The full record for one listing: content, attributes, review snippets, sales, return rate, and for a listing with options, its variants with their ids, prices, and stock. Read it before reporting on, editing, repricing, or restocking a listing; a search row is an excerpt, not the record.',
    input: z.object({ listing_id: listingId('listing_id to fetch.') }),
    parallelSafe: true,
  });
  define({
    name: 'get_inventory_alerts',
    description: 'Current low-stock and slow-mover alerts with stock levels and recent sales. Use for the daily briefing and before staging a restock.',
    input: z.object({}),
    parallelSafe: true,
  });
  define({
    name: 'get_order_issues',
    description: 'Open order exceptions: delays, return spikes, and buyer messages awaiting attention, each with a short excerpt.',
    input: z.object({}),
    parallelSafe: true,
  });
  define({
    name: 'get_pricing_context',
    description:
      'Price, cost and margin, allowed range, movement caps (max_price_delta_pct for permanent moves, max_promotion_discount_pct for promotions), and demand signal for one listing or variant; a listing with options adds a row per variant. Read it before proposing any price; a move is allowed only inside the range and both caps, and a refusal names each limit the move breaks.',
    input: z.object({ listing_id: listingId('listing_id or variant id to price.') }),
    parallelSafe: true,
  });
  define({
    name: 'get_pending_changes',
    description: 'Changes staged and not yet applied or discarded. Check it before staging, so a change already waiting is pointed out instead of staged again.',
    input: z.object({}),
    parallelSafe: true,
  });
  define({
    name: 'stage_listing_update',
    description: "Stage edits to one listing's content or attributes (title, description, attributes, category). Returns the staged change; the live listing is untouched.",
    input: z.object({
      listing_id: listingId(),
      fields: z.record(z.string(), z.union([z.string(), z.number()])).describe('Field name to new value, e.g. {"title": "..."}.'),
      note: note('One sentence on why the edit is right; shown on the card.'),
    }),
  });
  define({
    name: 'stage_price_update',
    description:
      "Stage a permanent price change for one or more listings or variants, priced from get_pricing_context; a listing with options is repriced by variant id, one item each. The staged change comes back with the backend's before and after margins and margin impact.",
    input: z.object({
      items: z.array(priceUpdateItemSchema).min(1).max(config.maxItemsPerChange).describe('Listings or variants to reprice, one entry each.'),
      note: note('One sentence on the goal and any assumption made.'),
    }),
  });
  define({
    name: 'stage_inventory_action',
    description:
      'Stage a restock, a pause, or a reactivation for one or more listings. A restock carries the quantity to add, names the variant on a listing with options, and is also how held-back stock (a hold, a block) goes on sale; a quantity past what is releasable comes back refused with the balances.',
    input: z.object({
      items: z.array(inventoryActionItemSchema).min(1).max(config.maxItemsPerChange).describe('Listings or variants to act on, one entry each.'),
      note: note('One sentence on the reasoning, figures from the alert.'),
    }),
  });
  define({
    name: 'stage_promotion',
    description: 'Stage a date-bound price move for a set of listings; every promotion has an end date. Use it for any move limited to particular dates, a rate increase included.',
    input: promotionDraftSchema.extend({
      listing_ids: z.array(z.string()).min(1).max(config.maxItemsPerChange).describe('Listings in scope, from a catalog read this session.'),
    }),
  });
  define({
    name: 'stage_campaign',
    description: 'Stage a campaign draft (name, objective, audience, budget, copy, dates), or a budget or copy change to an existing campaign_id.',
    input: campaignDraftSchema,
  });
  define({
    name: 'apply_change',
    description: 'Apply one staged change the operator has approved on the approval surface your instructions name. The only call that touches live state.',
    input: z.object({ change_id: changeId() }),
    // Without a host approval surface the runtime itself pauses for a human before the write.
    needsApproval: !config.requireHostApproval,
  });
  define({
    name: 'discard_change',
    description: 'Discard a staged change the operator decided against or moved on from, and say so; do not argue for applying it instead.',
    input: z.object({ change_id: changeId() }),
  });
  define({
    name: 'save_memory',
    description:
      'Save a fact about the store or how to run it (brand voice, pricing rules, goals, seasonal patterns) when the operator asks you to remember it. Never save listing, review, message, or metric text.',
    input: z.object({
      key: z.string().max(64).describe('Topic key; reuse an existing key to replace its value.'),
      value: z.string().max(200).describe('The fact, worded to stand on its own later.'),
      category: z.enum(['preference', 'constraint', 'context']).describe('constraint for a rule to respect; else preference/context.').optional(),
    }),
  });
  define({
    name: 'recall_memories',
    description:
      "Search the store's saved facts that are not in the Merchant context block: brand voice, pricing rules, seasonal notes, stated goals. Use it when such a fact would change what you write or recommend.",
    input: z.object({ topic: z.string().max(100).describe('Topic to search for, in a few words.') }),
    parallelSafe: true,
  });

  for (const component of handlers.components) {
    tools[component.name] = defineCommerceTool(
      handlers.frame,
      {
        name: component.name,
        description: component.description,
        input: component.payload,
        presentation: true,
        parallelSafe: true,
        run: (args, ctx) => handlers.present(component, handlers.callOf(ctx), args),
      },
      STATUS_READER,
    );
  }

  if (config.enableAnalysis) {
    define({ name: ANALYSIS_TOOL, description: RUN_ANALYSIS_DESCRIPTION, input: runAnalysisInput });
  }
  return tools;
}
