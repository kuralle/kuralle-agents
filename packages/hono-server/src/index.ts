import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { Context, Handler } from 'hono';
import {
  settledTurnEvents,
  sanitizePart,
  shouldEmit,
  type StreamEventFilter,
} from '@kuralle-agents/core';
import { runInputErrorBody, runInputErrorStatus } from './runInputErrors.js';
import type {
  StreamPart,
  RunOptions,
  Runtime,
  Session,
  SignalActor,
  UserInputContent,
} from '@kuralle-agents/core';

// PR-20 — re-export the OpenAI-compatible router. Lets consumers do:
//   import { createOpenAICompatRouter } from '@kuralle-agents/hono-server';
export {
  createOpenAICompatRouter,
  type CreateOpenAICompatRouterOptions,
  type ChatCompletionsRequest,
} from './openaiCompat.js';



export { createKuralleSseChatRouter, type KuralleSseChatRouterOptions } from './chatRouter.js';
export {
  createDeploymentRouter,
  type DeploymentPrincipal,
  type DeploymentRouterOptions,
  type ThreadExecutionCoordinator,
  type ThreadExecutionLease,
} from './deploymentRouter.js';
export {
  createDeploymentControlPlaneRouter,
  type DeploymentControlPlaneAuthorization,
  type DeploymentControlPlaneRouterOptions,
} from './deploymentControlPlaneRouter.js';


import { wantsRawStreamFormat } from './streamFormat.js';
import { debug } from './debug.js';

type WidgetWelcomeMode = 'off' | 'model' | 'static';

export type ChatRequest = {
  sessionId?: string;
  message: string;
  userId?: string;
};

export type ChatResponse = {
  sessionId: string;
  response: string;
  timestamp: string;
};

/**
 * Body for `POST /api/chat/resume` — delivers a signal (e.g. a human approval)
 * to a paused durable run and streams the resumed turn as SSE.
 */
export type ResumeRequest = {
  sessionId: string;
  signal: {
    signalId: string;
    requestId: string;
    name: string;
    decision?: 'approve' | 'deny';
    reason?: string;
    payload?: unknown;
  };
};

type AuditQuery =
  | { ok: true; value: { from?: Date; to?: Date; types?: string[] } }
  | { ok: false; error: string };

export type KuralleWebSocket = {
  send: (data: string) => void;
};

export type WebSocketTransportFrame =
  | { type: 'connected'; sessionId: string; timestamp: string }
  | { type: 'cancelled'; sessionId: string; timestamp: string }
  | { type: 'pong' };

export type WebSocketEvent = {
  data?: unknown;
};

export type WebSocketHandler = {
  onOpen?: (event: unknown, ws: KuralleWebSocket) => void;
  onMessage?: (event: WebSocketEvent, ws: KuralleWebSocket) => void | Promise<void>;
  onClose?: (event: unknown, ws: KuralleWebSocket) => void;
  onError?: (event: unknown, ws: KuralleWebSocket) => void;
};

export type UpgradeWebSocket = (
  handler: (c: Context) => WebSocketHandler
) => Handler;

export type KuralleChatRouterOptions = {
  runtime: Pick<
    Runtime,
    'run' | 'stream' | 'getSession' | 'deleteSession' | 'abortSession' | 'replayAuditLog'
  >;
  upgradeWebSocket?: UpgradeWebSocket;
  /**
   * Controls widget welcome behavior for `/agents/chat/:sessionId`.
   * - `off`: do not send a welcome turn on connect.
   * - `model`: generate welcome by calling `runtime.stream(...)`.
   * - `static`: send `widgetWelcomeMessage` directly without model inference.
   */
  widgetWelcomeMode?: WidgetWelcomeMode;
  /**
   * Whether `/agents/chat/:sessionId` should auto-greet on socket open.
   * Deprecated. Use `widgetWelcomeMode` instead.
   * Backward compatibility mapping:
   * - `false` => `off`
   * - `true` + `widgetWelcomeMessage` => `static`
   * - `true` + no message => `model`
   */
  sendWidgetWelcomeMessage?: boolean;
  /**
   * Optional static welcome text to send immediately on socket open.
   * If provided, this is sent directly instead of running a runtime turn.
   */
  widgetWelcomeMessage?: string;
  /**
   * Controls which StreamPart events are sent to external clients (SSE + widget/flow WebSockets).
   * - `'safe'`: events classified as `client` by core, with errors sanitized.
   * - `'all'`: full stream (Studio / dev tooling).
   * - function: custom predicate; return true to emit.
   * @default 'safe'
   */
  streamFilter?: StreamEventFilter;
  /**
   * Who a `/api/chat/resume` decision is attributed to in the durable audit log.
   *
   * Derive this from your own authentication — a session cookie, a bearer token, the
   * request context. It is deliberately NOT read from the request body: a client that
   * could name its own actor could approve as anyone.
   *
   * Omitted, decisions are attributed to the service itself (`hono-resume`), which is
   * honest but means the audit log cannot tell you which human approved.
   */
  resolveSignalActor?: (c: Context) => SignalActor | undefined | Promise<SignalActor | undefined>;
};

const parseJsonBody = async <T>(c: Context): Promise<T | null> => {
  try {
    return await c.req.json<T>();
  } catch {
    return null;
  }
};


/** A UIMessage part as sent by `useChat` (text or file). File parts carry a URL
 *  (blob/data URL) + mediaType — the ai-chatbot multimodal shape. */
interface UIMessagePartLike {
  type: string;
  text?: string;
  url?: string;
  mediaType?: string;
  filename?: string;
}

/**
 * Map a UIMessage's parts to runtime `UserInputContent`. Text-only input collapses
 * to a plain string (byte-identical to the prior text-only behavior); when any file
 * part is present, returns AI SDK multimodal content (text + file parts) so images,
 * documents, and voice notes reach the model instead of being dropped.
 */
const partsToUserInput = (parts: UIMessagePartLike[]): string | UserInputContent => {
  const content: Exclude<UserInputContent, string> = [];
  for (const p of parts) {
    if (p.type === 'text' && typeof p.text === 'string') {
      content.push({ type: 'text', text: p.text });
    } else if (p.type === 'file' && typeof p.url === 'string' && typeof p.mediaType === 'string') {
      content.push({ type: 'file', data: p.url, mediaType: p.mediaType, filename: p.filename });
    }
  }
  const hasFile = content.some((part) => part.type === 'file');
  if (!hasFile) {
    return content.map((part) => (part.type === 'text' ? part.text : '')).join('');
  }
  return content;
};

const extractInputFromBody = (
  body: Record<string, unknown>,
): { input: string | UserInputContent; sessionId?: string } => {
  if (typeof body.message === 'string') {
    return { input: body.message, sessionId: body.sessionId as string | undefined };
  }

  if (Array.isArray(body.messages) && body.messages.length > 0) {
    const messages = body.messages as Array<{ parts?: UIMessagePartLike[] }>;
    const lastMessage = messages[messages.length - 1];
    if (lastMessage.parts && Array.isArray(lastMessage.parts)) {
      const input = partsToUserInput(lastMessage.parts);
      const sessionId =
        typeof body.sessionId === 'string'
          ? body.sessionId
          : typeof body.id === 'string'
            ? body.id
            : undefined;
      return { input, sessionId };
    }
  }

  return { input: '', sessionId: undefined };
};

const coerceToString = (data: unknown): string => {
  if (typeof data === 'string') {
    return data;
  }

  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }

  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data.buffer as ArrayBuffer);
  }

  return String(data ?? '');
};

async function* iterateRuntimeParts(
  runtime: Pick<Runtime, 'run'>,
  opts: RunOptions,
): AsyncGenerator<StreamPart> {
  const handle = runtime.run({
    ...opts,
    sessionId: opts.sessionId ?? crypto.randomUUID(),
  });
  yield* settledTurnEvents(handle);
}

const collectResponse = async (
  runtime: Pick<Runtime, 'run'>,
  message: string,
  abortSignal: AbortSignal,
  sessionId?: string,
  userId?: string,
  idempotencyKey?: string,
): Promise<{ sessionId: string; response: string }> => {
  let response = '';
  let resolvedSessionId = sessionId ?? '';

  const handle = runtime.run({ input: message, sessionId: sessionId ?? crypto.randomUUID(), userId, abortSignal, idempotencyKey });
  for await (const part of handle.events) {
    if (part.type === 'text-delta') {
      response += part.payload.delta;
    }

    if (part.type === 'error') {
      throw new Error(part.payload.error);
    }

    if (part.type === 'done') {
      resolvedSessionId = part.payload.sessionId;
    }
  }

  const result = await handle;
  return {
    response: response || result.text,
    sessionId: resolvedSessionId,
  };
};

const sendSSEPart = async (
  stream: { writeSSE: (data: { event: string; data: string }) => Promise<void> },
  part: StreamPart,
  filter: StreamEventFilter,
) => {
  if (!shouldEmit(part, filter)) return;
  const safe = sanitizePart(part);
  await stream.writeSSE({ event: safe.type, data: JSON.stringify(safe) });
};

const sendStreamPartToWs = (
  ws: KuralleWebSocket,
  part: StreamPart,
  filter: StreamEventFilter,
) => {
  if (!shouldEmit(part, filter)) return;
  ws.send(JSON.stringify(sanitizePart(part)));
};

const sendTransportFrameToWs = (
  ws: KuralleWebSocket,
  frame: WebSocketTransportFrame,
) => {
  ws.send(JSON.stringify(frame));
};

const errorPart = (message: string): StreamPart => ({
  channel: 'client',
  type: 'error',
  payload: { error: message },
});

const formatSessionResponse = (session: Session) => ({
  sessionId: session.id,
  currentAgent: session.currentAgent ?? session.activeAgentId,
  messageCount: session.messages.length,
  messages: session.messages,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
});

const parseAuditQuery = (c: Context): AuditQuery => {
  const fromRaw = c.req.query('from');
  const toRaw = c.req.query('to');
  const typesRaw = c.req.query('types');
  const value: { from?: Date; to?: Date; types?: string[] } = {};

  if (fromRaw) {
    const from = new Date(fromRaw);
    if (Number.isNaN(from.getTime())) return { ok: false, error: 'from must be a valid date' };
    value.from = from;
  }
  if (toRaw) {
    const to = new Date(toRaw);
    if (Number.isNaN(to.getTime())) return { ok: false, error: 'to must be a valid date' };
    value.to = to;
  }
  if (typesRaw) {
    const types = typesRaw
      .split(',')
      .map(type => type.trim())
      .filter(Boolean);
    if (types.length > 0) value.types = types;
  }
  return { ok: true, value };
};

const resolveWidgetWelcomeMode = (
  mode: WidgetWelcomeMode | undefined,
  sendWidgetWelcomeMessage: boolean | undefined,
  widgetWelcomeMessage: string | undefined
): WidgetWelcomeMode => {
  if (mode) return mode;
  if (sendWidgetWelcomeMessage === false) return 'off';
  if ((widgetWelcomeMessage ?? '').trim().length > 0) return 'static';
  return 'model';
};

export const createKuralleChatRouter = ({
  runtime,
  upgradeWebSocket,
  widgetWelcomeMode,
  sendWidgetWelcomeMessage = true,
  widgetWelcomeMessage,
  streamFilter: streamFilterOption,
  resolveSignalActor,
}: KuralleChatRouterOptions): Hono => {
  const streamFilter: StreamEventFilter = streamFilterOption ?? 'safe';
  const app = new Hono();
  const effectiveWelcomeMode = resolveWidgetWelcomeMode(
    widgetWelcomeMode,
    sendWidgetWelcomeMessage,
    widgetWelcomeMessage
  );

  const sendHarnessPartToWs = (ws: KuralleWebSocket, part: StreamPart) =>
    sendStreamPartToWs(ws, part, streamFilter);

  /** The socket outlives the turn, so every turn ends in exactly one `done`, after any error. */
  const sendTurnToWs = async (ws: KuralleWebSocket, turn: RunOptions & { sessionId: string }) => {
    let done: StreamPart = { channel: 'client', type: 'done', payload: { sessionId: turn.sessionId } };
    let reported = false;
    try {
      for await (const part of iterateRuntimeParts(runtime, turn)) {
        if (part.type === 'done') {
          done = part;
          continue;
        }
        reported ||= part.type === 'error';
        sendHarnessPartToWs(ws, part);
      }
    } catch (error) {
      console.error('[Kuralle] WebSocket turn failed:', error);
      if (!reported) {
        sendHarnessPartToWs(
          ws,
          errorPart(
            streamFilter === 'all'
              ? (error as Error).message
              : 'An error occurred. Please try again.',
          ),
        );
      }
    }
    sendHarnessPartToWs(ws, done);
  };

  app.get('/health', (c) => c.json({ status: 'ok' }));

  app.post('/api/chat', async (c) => {
    const body = await parseJsonBody<ChatRequest>(c);
    if (!body || !body.message) {
      return c.json({ error: 'message required' }, 400);
    }

    try {
      const result = await collectResponse(
        runtime,
        body.message,
        c.req.raw.signal,
        body.sessionId,
        body.userId,
        c.req.header('idempotency-key'),
      );

      return c.json({
        sessionId: result.sessionId,
        response: result.response,
        timestamp: new Date().toISOString(),
      } satisfies ChatResponse);
    } catch (error) {
      return c.json(runInputErrorBody(error), runInputErrorStatus(error));
    }
  });

  app.post('/api/chat/stream', async (c) => {
    const body = await parseJsonBody<Record<string, unknown>>(c);
    if (!body) {
      return c.json({ error: 'invalid body' }, 400);
    }

    const { input, sessionId } = extractInputFromBody(body);

    if (!input) {
      return c.json({ error: 'message required' }, 400);
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        try {
          for await (const part of iterateRuntimeParts(runtime, {
            abortSignal: c.req.raw.signal,
            idempotencyKey: c.req.header('idempotency-key'),
            input,
            sessionId,
            userId: body.userId as string | undefined,
          })) {
            if (part.type === 'text-delta') {
              controller.enqueue(encoder.encode(part.payload.delta));
            }
          }
        } catch (error) {
          controller.enqueue(encoder.encode(`\nError: ${(error as Error).message}`));
        }
        controller.close();
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Transfer-Encoding': 'chunked',
      },
    });
  });

  app.post('/api/chat/sse', async (c) => {
    const body = await parseJsonBody<Record<string, unknown>>(c);
    if (!body) {
      return c.json({ error: 'invalid body' }, 400);
    }

    const { input, sessionId: bodySessionId } = extractInputFromBody(body);
    if (!input) {
      return c.json({ error: 'message required' }, 400);
    }

    const sessionId =
      bodySessionId ??
      (typeof body.sessionId === 'string' ? body.sessionId : undefined) ??
      crypto.randomUUID();
    const userId = typeof body.userId === 'string' ? body.userId : undefined;

    if (wantsRawStreamFormat(c)) {
      return streamSSE(c, async (stream) => {
        try {
          for await (const part of iterateRuntimeParts(runtime, {
            abortSignal: c.req.raw.signal,
            idempotencyKey: c.req.header('idempotency-key'),
            input,
            sessionId,
            userId,
          })) {
            await sendSSEPart(stream, part, streamFilter);
          }
        } catch (error) {
          console.error('[Kuralle] SSE stream error:', error);
          const message =
            streamFilter === 'all'
              ? (error as Error).message
              : 'An error occurred. Please try again.';
          await stream.writeSSE({
            event: 'error',
            data: JSON.stringify({ error: message }),
          });
        }
      });
    }

    const handle = runtime.run({
      input, sessionId, userId, abortSignal: c.req.raw.signal,
      idempotencyKey: c.req.header('idempotency-key'),
    });
    return handle.toUIMessageStreamResponse({ sessionId });
  });

  app.post('/api/chat/resume', async (c) => {
    const body = await parseJsonBody<ResumeRequest>(c);
    if (
      !body?.sessionId ||
      !body.signal?.signalId ||
      !body.signal?.requestId ||
      !body.signal?.name
    ) {
      return c.json(
        { error: 'sessionId and signal { signalId, requestId, name } required' },
        400,
      );
    }

    // Never from the body — a client that names its own actor can approve as anyone.
    const actor: SignalActor = (await resolveSignalActor?.(c)) ?? {
      id: 'hono-resume',
      type: 'service',
    };

    return streamSSE(c, async (stream) => {
      try {
        for await (const part of iterateRuntimeParts(runtime, {
          abortSignal: c.req.raw.signal,
          sessionId: body.sessionId,
          signalDelivery: {
            signalId: body.signal.signalId,
            requestId: body.signal.requestId,
            name: body.signal.name,
            actor,
            decision: body.signal.decision,
            reason: body.signal.reason,
            payload: body.signal.payload,
          },
        })) {
          await sendSSEPart(stream, part, streamFilter);
        }
      } catch (error) {
        console.error('[Kuralle] SSE resume error:', error);
        const message =
          streamFilter === 'all'
            ? (error as Error).message
            : 'An error occurred. Please try again.';
        await stream.writeSSE({
          event: 'error',
          data: JSON.stringify({ error: message }),
        });
      }
    });
  });

  app.get('/api/session/:id', async (c) => {
    const sessionId = c.req.param('id');
    const session = await runtime.getSession(sessionId);

    if (!session) {
      return c.json({ error: 'Session not found' }, 404);
    }

    return c.json(formatSessionResponse(session));
  });

  app.get('/api/sessions/:id/audit', async (c) => {
    const sessionId = c.req.param('id');
    const query = parseAuditQuery(c);
    if (!query.ok) {
      return c.json({ error: query.error }, 400);
    }

    try {
      const entries = await runtime.replayAuditLog(sessionId, query.value);
      return c.json({ entries, total: entries.length });
    } catch (error) {
      return c.json({ error: (error as Error).message }, 500);
    }
  });

  app.delete('/api/session/:id', async (c) => {
    const sessionId = c.req.param('id');
    await runtime.deleteSession(sessionId);
    return c.json({ success: true });
  });

  // Agent configuration endpoint
  app.get('/api/agent/:agentId', (c) => {
    const agentId = c.req.param('agentId');

    // Get the base URL for WebSocket connections
    const protocol = c.req.header('x-forwarded-proto') || (c.req.url.startsWith('https://') ? 'wss' : 'ws');
    const host = c.req.header('host') || c.req.header('x-forwarded-host') || 'localhost:3333';
    const wsBaseUrl = `${protocol}://${host}`;

    // Return agent configuration
    // In production, this would look up the agent in a database
    const agentConfig = {
      id: agentId,
      name: agentId === 'support' ? 'Support Agent' :
            agentId === 'hospital' ? 'Hospital Support' :
            agentId === 'triage' ? 'Triage Agent' : 'Unknown Agent',
      wsUrl: `${wsBaseUrl}/agents/chat`,
      status: 'active',
      capabilities: ['chat', 'streaming'],
      config: {
        primaryColor: "#14B8A6",
        position: "bottom-right",
        theme: "light",
        title: agentId === 'hospital' ? "Hospital Support" : "Chat Support",
        subtitle: "We're here to help!",
        avatarUrl: undefined,
        maxRetries: 3,
        reconnectDelay: 1000
      }
    };

    return c.json(agentConfig);
  });

  // Agent WebSocket endpoint for widgets (matches widget client expectations)
  if (upgradeWebSocket) {
    app.get('/agents/chat/:sessionId', upgradeWebSocket((c) => {
      const sessionId = c.req.param('sessionId') ?? '';

      return {
        onOpen: async (_event, ws) => {
          debug(`[Kuralle] New widget connection: ${sessionId}`);

          // Send connected message
          sendTransportFrameToWs(ws, {
            type: 'connected',
            sessionId,
            timestamp: new Date().toISOString(),
          });

          if (effectiveWelcomeMode !== 'off') {
            const staticWelcome = widgetWelcomeMessage?.trim();
            if (effectiveWelcomeMode === 'static') {
              const welcomeId = crypto.randomUUID();
              sendHarnessPartToWs(ws, {
                channel: 'client',
                type: 'text-start',
                payload: { id: welcomeId },
              });
              sendHarnessPartToWs(ws, {
                channel: 'client',
                type: 'text-delta',
                payload: {
                  id: welcomeId,
                  delta: staticWelcome || 'Hello! How can I help you today?',
                },
              });
              sendHarnessPartToWs(ws, {
                channel: 'client',
                type: 'text-end',
                payload: { id: welcomeId },
              });
              sendHarnessPartToWs(ws, {
                channel: 'client',
                type: 'done',
                payload: { sessionId },
              });
            } else {
              // Optionally start conversation with a generated greeting.
              try {
                const systemPrompt = `[SYSTEM: A new user has connected to the chat widget. Greet them warmly and introduce yourself briefly. Ask how you can help them today.]`;

                for await (const part of iterateRuntimeParts(runtime, {
                  input: systemPrompt,
                  sessionId,
                  userId: 'widget-user',
                })) {
                  sendHarnessPartToWs(ws, part);
                }
              } catch (error) {
                console.error(`[Kuralle] Failed to send greeting for session ${sessionId}:`, error);
                // Send a simple greeting if streaming fails
                const fallbackId = crypto.randomUUID();
                sendHarnessPartToWs(ws, {
                  channel: 'client',
                  type: 'text-start',
                  payload: { id: fallbackId },
                });
                sendHarnessPartToWs(ws, {
                  channel: 'client',
                  type: 'text-delta',
                  payload: {
                    id: fallbackId,
                    delta: 'Hello! How can I help you today?',
                  },
                });
                sendHarnessPartToWs(ws, {
                  channel: 'client',
                  type: 'text-end',
                  payload: { id: fallbackId },
                });
                sendHarnessPartToWs(ws, {
                  channel: 'client',
                  type: 'done',
                  payload: { sessionId },
                });
              }
            }
          }
        },

        async onMessage(event, ws) {
          try {
            const payload = JSON.parse(coerceToString(event.data));

            // Handle the widget's message format
            const input = payload.message;
            if (typeof input !== 'string' || !input.trim()) {
              sendHarnessPartToWs(ws, errorPart('message content required'));
              return;
            }

            await sendTurnToWs(ws, { input, sessionId, userId: payload.userId });
          } catch (error) {
            console.error('[Kuralle] Widget WebSocket error:', error);
            sendHarnessPartToWs(
              ws,
              errorPart(
                streamFilter === 'all'
                  ? (error as Error).message
                  : 'An error occurred. Please try again.',
              ),
            );
          }
        },
      };
    }));
  }

  if (upgradeWebSocket) {
    app.get('/ws/:sessionId', upgradeWebSocket((c) => {
      const sessionId = c.req.param('sessionId') ?? '';

      return {
        onOpen(_event, ws) {
          sendTransportFrameToWs(ws, {
            type: 'connected',
            sessionId,
            timestamp: new Date().toISOString(),
          });
        },

        async onMessage(event, ws) {
          try {
            const payload = JSON.parse(coerceToString(event.data));

            // Handle cancellation (barge-in)
            if (payload.type === 'cancel') {
              runtime.abortSession(sessionId, payload.reason ?? 'User interrupted');
              sendTransportFrameToWs(ws, {
                type: 'cancelled',
                sessionId,
                timestamp: new Date().toISOString(),
              });
              return;
            }

            const input = payload.content ?? payload.message;

            if (payload.type === 'message') {
              if (typeof input !== 'string' || !input.trim()) {
                sendHarnessPartToWs(ws, errorPart('message content required'));
                return;
              }
              await sendTurnToWs(ws, { input, sessionId, userId: payload.userId });

              return;
            }

            if (payload.type === 'ping') {
              sendTransportFrameToWs(ws, { type: 'pong' });
            }
          } catch (error) {
            console.error('[Kuralle] Flow WebSocket error:', error);
            sendHarnessPartToWs(
              ws,
              errorPart(
                streamFilter === 'all'
                  ? (error as Error).message
                  : 'An error occurred. Please try again.',
              ),
            );
          }
        },
      };
    }));
  }

  return app;
};

export type { StreamPart };
