import type { z } from 'zod';

const TIMEOUT_MS = 8_000;
const ATTEMPTS = 3;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ApiClient {
  get<T>(path: string, schema: z.ZodType<T>): Promise<T>;
  /** Every write carries a key, so the receiving system can recognise a repeat. */
  post<T>(path: string, body: object, idempotencyKey: string, schema: z.ZodType<T>): Promise<T>;
}

/** Talks to your existing systems. Responses are validated, so a contract change fails here, not in a reply. */
export function createApiClient(options: { baseUrl: string; token: string; fetch?: typeof fetch }): ApiClient {
  const send = options.fetch ?? fetch;
  const baseUrl = options.baseUrl.endsWith('/') ? options.baseUrl.slice(0, -1) : options.baseUrl;

  async function attempt(path: string, init: RequestInit): Promise<unknown> {
    const response = await send(`${baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.ok) return response.json();
    throw new ApiError(response.status, path, await response.text());
  }

  async function request<T>(path: string, init: RequestInit, schema: z.ZodType<T>): Promise<T> {
    for (let tries = 1; ; tries += 1) {
      try {
        return schema.parse(await attempt(path, init));
      } catch (error) {
        const transient = error instanceof ApiError ? error.status >= 500 : isNetworkFailure(error);
        if (!transient || tries === ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** tries));
      }
    }
  }

  const authorization = `Bearer ${options.token}`;
  return {
    get: (path, schema) => request(path, { headers: { authorization } }, schema),
    post: (path, body, idempotencyKey, schema) =>
      request(
        path,
        {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
          body: JSON.stringify(body),
        },
        schema,
      ),
  };
}

function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError');
}
