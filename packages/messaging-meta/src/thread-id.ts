import { MessagingError } from '@kuralle-agents/messaging';

/** A conversation between one business account and one customer on a Meta platform. */
export interface MetaThreadAddress {
  /** WhatsApp phone number ID, Messenger page ID, or Instagram account ID. */
  businessId: string;
  /** The customer's ID on that platform. */
  userId: string;
}

/**
 * Build the thread ID `<platform>:<businessId>:<userId>`.
 *
 * Both IDs are required. A thread without a customer would be shared by every
 * customer the platform could not identify.
 */
export function encodeMetaThreadId(platform: string, address: MetaThreadAddress): string {
  assertSegment(platform, 'business ID', address.businessId);
  assertSegment(platform, 'customer ID', address.userId);
  return `${platform}:${address.businessId}:${address.userId}`;
}

/**
 * Read the address a send method was given: a thread ID built by
 * {@link encodeMetaThreadId}, or a bare customer ID, which is sent from
 * `defaultBusinessId`.
 *
 * @throws {MessagingError} `INVALID_THREAD_ID` for a malformed ID or one from
 *         another platform, so it never reaches Meta as a recipient.
 */
export function resolveMetaAddress(
  platform: string,
  to: string,
  defaultBusinessId: string,
): MetaThreadAddress {
  const segments = to.split(':');
  if (segments.length === 1) {
    assertSegment(platform, 'customer ID', to);
    return { businessId: defaultBusinessId, userId: to };
  }
  const [prefix, businessId, userId] = segments;
  if (segments.length !== 3 || prefix !== platform || !businessId || !userId) {
    throw invalid(platform, `"${to}" is not a ${platform} thread ID`);
  }
  return { businessId, userId };
}

function assertSegment(platform: string, name: string, value: string): void {
  if (!value || value.includes(':')) {
    throw invalid(platform, `invalid ${name} "${value}"`);
  }
}

function invalid(platform: string, detail: string): MessagingError {
  return new MessagingError(`Cannot address message: ${detail}`, 'INVALID_THREAD_ID', platform);
}
