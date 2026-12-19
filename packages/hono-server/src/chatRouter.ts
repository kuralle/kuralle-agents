import { Hono } from 'hono';
import type { Context } from 'hono';
import {
  sanitizePart,
  settledTurnEvents,
  shouldEmit,
  type Runtime,
  type StreamEventFilter,
  type TurnHandle,
} from '@kuralle-agents/core';


export type ChatRequest = {
  sessionId?: string;
  message: string;
  userId?: string;
};

export type KuralleSseChatRouterOptions = {
  runtime: Runtime;
  streamFilter?: StreamEventFilter;
};

const parseJsonBody = async <T>(c: Context): Promise<T | null> => {
  try {
    return await c.req.json<T>();
  } catch {
    return null;
  }
};

export function createKuralleSseChatRouter({
  runtime,
  streamFilter: streamFilterOption,
}: KuralleSseChatRouterOptions): Hono {
  const streamFilter: StreamEventFilter = streamFilterOption ?? 'safe';
  const app = new Hono();

  app.get('/health', (c) => c.json({ status: 'ok' }));

  app.post('/api/chat/sse', async (c) => {
    const body = await parseJsonBody<ChatRequest>(c);
    if (!body?.message) {
      return c.json({ error: 'message required' }, 400);
    }

    const sessionId = body.sessionId ?? crypto.randomUUID();
    const handle: TurnHandle = runtime.run({
      abortSignal: c.req.raw.signal,
      idempotencyKey: c.req.header('idempotency-key'),
      sessionId,
      input: body.message,
      userId: body.userId,
    });

    const encoder = new TextEncoder();

    let cancelled = false;
    const filtered = new ReadableStream({
      async start(controller) {
        try {
          for await (const part of settledTurnEvents(handle)) {
            if (cancelled) return;
            if (!shouldEmit(part, streamFilter)) continue;
            const safe = sanitizePart(part);
            const payload = `data: ${JSON.stringify(safe)}\n\n`;
            controller.enqueue(encoder.encode(payload));
          }
          if (!cancelled) controller.close();
        } catch (error) {
          if (cancelled) return;
          const message =
            streamFilter === 'all'
              ? (error as Error).message
              : 'An error occurred. Please try again.';
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({
              channel: 'client',
              type: 'error',
              payload: { error: message },
            })}\n\n`),
          );
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
        handle.cancel('SSE disconnected');
      },
    });

    return new Response(filtered, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    });
  });

  return app;
}
