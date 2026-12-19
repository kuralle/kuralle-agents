import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import type { LoggedEvent, StreamPart, UserInputContent } from '@kuralle-agents/core';
import type {
  Auth,
  Client,
  Cursor,
  InputResponse,
  SendOptions,
  Session,
  Target,
  TurnResponse,
} from '../types.js';
import {
  AttachCursor,
  EventSequencer,
  authHeaders,
  createTurnResponse,
  followNdjsonEvents,
  readNdjsonEventStream,
  sessionRouteBase,
} from './shared.js';
import { consumeCloudflareBody, flushSseBuffer, parseJsonTurnResponse } from './frame-parser.js';

const DEFAULT_TIMEOUT_MS = 90_000;

interface CloudflareTarget {
  url: string;
  agentName: string;
  auth?: Auth;
}

function websocketOrigin(target: CloudflareTarget, sessionId: string): URL {
  const base = new URL(target.url);
  if (base.protocol === 'https:') base.protocol = 'wss:';
  else if (base.protocol === 'http:') base.protocol = 'ws:';
  base.pathname = `/agents/${encodeURIComponent(target.agentName)}/${encodeURIComponent(sessionId)}`;
  if (target.auth?.token) base.searchParams.set('token', target.auth.token);
  return base;
}

function httpOrigin(target: CloudflareTarget): string {
  const base = new URL(target.url);
  if (base.protocol === 'ws:') base.protocol = 'http:';
  else if (base.protocol === 'wss:') base.protocol = 'https:';
  return base.toString().replace(/\/$/, '');
}

export class CloudflareSession implements Session {
  readonly id: string;
  private readonly attachCursor: AttachCursor;

  constructor(
    private readonly target: CloudflareTarget,
    sessionId: string,
    cursor?: Cursor,
  ) {
    this.id = sessionId;
    this.attachCursor = new AttachCursor(cursor);
  }

  async send(message: string | UserInputContent, opts?: SendOptions): Promise<TurnResponse> {
    const parts = typeof message === 'string' ? [{ type: 'text', text: message }] : message.map(part => {
      if (part.type === 'text') return part;
      const data = part.type === 'file' ? part.data : part.image;
      if (typeof data !== 'string' && !(data instanceof URL)) throw new Error('Use a URL for file inputs.');
      return { type: 'file', url: String(data), mediaType: part.mediaType, filename: part.type === 'file' ? part.filename : undefined };
    });
    return this.runWebSocketTurn(parts, opts);
  }

  async respond(responses: InputResponse[], opts?: SendOptions): Promise<TurnResponse> {
    if (responses.length !== 1) throw new Error('A single pending request must be answered per turn.');
    const { requestId, decision, signalName, reason, payload } = responses[0]!;
    const target = this.target;
    const sessionId = this.id;
    async function* execute(): AsyncGenerator<LoggedEvent> {
      const url = new URL(websocketOrigin(target, sessionId).pathname + '/resume', httpOrigin(target));
      const response = await fetch(url, {
        method: 'POST', headers: { ...authHeaders(target.auth), 'content-type': 'application/json' },
        signal: opts?.abortSignal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        body: JSON.stringify({
          requestId, signalId: opts?.idempotencyKey ?? randomUUID(),
          name: decision === undefined ? signalName ?? '__signal' : '__approval',
          decision, reason, payload,
        }),
      });
      if (!response.ok) throw new Error(`Cloudflare resume failed (${response.status})`);
      const sequencer = new EventSequencer();
      for (const part of parseJsonTurnResponse(await response.json() as { response?: string })) yield sequencer.logged(part);
      yield sequencer.logged({ channel: 'client', type: 'done', payload: { sessionId } });
    }
    return createTurnResponse(execute(), sessionId);
  }

  async cancel(reason?: string): Promise<void> {
    const headers = {
      ...authHeaders(this.target.auth),
      'content-type': 'application/json',
    };
    const response = await fetch(
      `${sessionRouteBase(httpOrigin(this.target), this.target.agentName, this.id)}/cancel`,
      { method: 'POST', headers, body: JSON.stringify(reason ? { reason } : {}) },
    );
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Hosted cancel failed (${response.status}): ${detail.slice(0, 500)}`);
    }
  }

  stream(opts?: {
    startIndex?: number;
    follow?: boolean;
    signal?: AbortSignal;
  }): AsyncIterable<LoggedEvent> {
    const session = this;
    return {
      async *[Symbol.asyncIterator]() {
        const from = opts?.startIndex ?? session.attachCursor.take() ?? 0;
        const follow = opts?.follow ?? false;
        const query = new URLSearchParams({
          from: String(from),
          follow: String(follow),
        });
        const headers = authHeaders(session.target.auth);
        const response = await fetch(
          `${sessionRouteBase(httpOrigin(session.target), session.target.agentName, session.id)}/events?${query}`,
          { headers, signal: opts?.signal },
        );
        if (!response.ok) {
          const detail = await response.text().catch(() => '');
          throw new Error(`Hosted stream failed (${response.status}): ${detail.slice(0, 500)}`);
        }
        if (follow) {
          yield* followNdjsonEvents(response, opts?.signal);
          return;
        }
        yield* readNdjsonEventStream(response);
      },
    };
  }

  async snapshot(): Promise<{ events: LoggedEvent[]; cursor: Cursor }> {
    const headers = authHeaders(this.target.auth);
    const response = await fetch(
      `${sessionRouteBase(httpOrigin(this.target), this.target.agentName, this.id)}/snapshot?limit=1000`,
      { headers },
    );
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Hosted snapshot failed (${response.status}): ${detail.slice(0, 500)}`);
    }
    return response.json() as Promise<{ events: LoggedEvent[]; cursor: Cursor }>;
  }

  private runWebSocketTurn(parts: unknown[], opts?: SendOptions): TurnResponse {
    const { target, id: sessionId } = this;
    async function* execute(): AsyncGenerator<LoggedEvent> {
      const signal = opts?.abortSignal;
      signal?.throwIfAborted();
      const requestId = randomUUID();
      const sequencer = new EventSequencer(requestId);
      const state = { buffer: '' };
      const ws = new WebSocket(websocketOrigin(target, sessionId));
      const stream = new ReadableStream<LoggedEvent>({
        start(controller) {
          let closed = false;
          const finish = (error?: unknown) => {
            if (closed) return;
            closed = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            if (error) controller.error(error);
            else controller.close();
            ws.close();
          };
          const abort = () => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ id: requestId, type: 'cf_agent_chat_request_cancel' }));
            }
            finish(signal?.reason ?? new Error('Cloudflare turn cancelled'));
          };
          const timer = setTimeout(abort, DEFAULT_TIMEOUT_MS);
          signal?.addEventListener('abort', abort, { once: true });
          const emit = (part: StreamPart) => controller.enqueue(sequencer.logged(part));
          ws.once('open', () => {
            if (closed) return;
            ws.send(JSON.stringify({
              type: 'cf_agent_use_chat_request', id: requestId,
              init: { method: 'POST', body: JSON.stringify({
                id: requestId, trigger: 'submit-message',
                messages: [{ id: opts?.idempotencyKey ?? randomUUID(), role: 'user', parts }],
              }) },
            }));
          });
          ws.on('message', raw => {
            if (closed) return;
            let frame: Record<string, unknown>;
            try { frame = JSON.parse(String(raw)); } catch { return; }
            if (frame?.type !== 'cf_agent_use_chat_response' || frame.id !== requestId) return;
            if (frame.error || frame.outcome === 'recovering') return finish(new Error('Cloudflare turn did not complete'));
            if (typeof frame.body === 'string' && frame.body) consumeCloudflareBody(frame.body, state, emit);
            if (frame.done === true) {
              flushSseBuffer(state, emit);
              emit({ channel: 'client', type: 'done', payload: { sessionId } });
              finish();
            }
          });
          ws.once('error', finish);
          ws.once('close', () => finish(new Error('Cloudflare connection closed before completion')));
        },
      });
      try {
        for await (const event of stream) yield event;
      } finally {
        ws.close();
      }
    }
    return createTurnResponse(execute(), sessionId);
  }
}

export function cloudflareTransport(target: Extract<Target, { kind: 'cloudflare' }>): Client {
  const cfTarget: CloudflareTarget = {
    url: target.url,
    agentName: target.agentName,
    auth: target.auth,
  };
  return {
    sessions: {
      create(): Session {
        return new CloudflareSession(cfTarget, randomUUID());
      },
      attach(sessionId: string, cursor?: Cursor): Session {
        return new CloudflareSession(cfTarget, sessionId, cursor);
      },
    },
  };
}
