// Sanitizing and fencing text the model reads as data. Each role defines one `Fence`; its
// label is a source literal, never built from runtime values, so untrusted text cannot
// reproduce the boundary.

const INVISIBLE_RANGES: Array<[number, number]> = [
  [0x00ad, 0x00ad],
  [0x200b, 0x200f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0x061c, 0x061c],
  [0x180e, 0x180e],
  [0x206a, 0x206f],
  [0xfe00, 0xfe0f],
  [0xfff9, 0xfffb],
  [0xfeff, 0xfeff],
  [0xe0000, 0xe007f],
  [0xe0100, 0xe01ef],
];

const INVISIBLE = new RegExp(
  '[' +
    INVISIBLE_RANGES.map(([lo, hi]) => `\\u{${lo.toString(16)}}-\\u{${hi.toString(16)}}`).join('') +
    ']',
  'gu',
);

const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

const TURN_INDICATOR = /((?:\r\n|\r|\n)[ \t]*(?:\r\n|\r|\n)[ \t]*)(human|assistant|system|user)[ \t]*:/gi;
const LEADING_TURN_INDICATOR = /^(\s*)(human|assistant|system|user)[ \t]*:/i;

const TAG_ATTRS =
  "(?:[ \\t]+[\\w:.-]{1,40}[ \\t]*=[ \\t]*(?:\"[^\"]{0,200}\"|'[^']{0,200}'|[^\\s\"'>]{1,200})){0,8}";
const SPECIAL_TOKEN = new RegExp(
  '<[ \\t]*/?[ \\t]*(?:' +
    '(?:[a-z][\\w.-]{0,30}:)?(?:transcript|conversation|function_calls|function_results' +
    '|invoke|tool_use|tool_result|system|human|user|assistant)' +
    '|[a-z][\\w.-]{0,30}:(?:parameter|result)' +
    ')\\b' +
    TAG_ATTRS +
    '[ \\t]*/?>' +
    '|<\\|[^|<>\\r\\n]{1,64}\\|>',
  'gi',
);

const WHITESPACE_RUN = /\s+/g;

export const MAX_FENCED_CHARS = 12_000;

const markerPatterns = new Map<string, RegExp>();

function markerPattern(label: string): RegExp {
  let pattern = markerPatterns.get(label);
  if (!pattern) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(`<\\s*/?\\s*${escaped}(?![A-Za-z0-9_])(?:[^<>]*>)?`, 'gi');
    markerPatterns.set(label, pattern);
  }
  return pattern;
}

export class Fence {
  constructor(
    readonly label: string,
    readonly notice: string,
  ) {}

  get open(): string {
    return `<${this.label}>`;
  }

  get close(): string {
    return `</${this.label}>`;
  }

  sanitizeText(text: string, maxChars?: number | null): string {
    let out = text.normalize('NFKC');
    out = out.replace(INVISIBLE, '');
    out = out.replace(CONTROL, ' ');
    const marker = markerPattern(this.label);
    for (;;) {
      const stripped = out.replace(marker, '[removed]').replace(SPECIAL_TOKEN, '[removed]');
      if (stripped === out) break;
      out = stripped;
    }
    out = out.replace(TURN_INDICATOR, '$1$2 -');
    if (maxChars != null && out.length > maxChars) {
      const suffix = ' ...[truncated]';
      out = maxChars > suffix.length ? out.slice(0, maxChars - suffix.length) + suffix : out.slice(0, maxChars);
    }
    return out;
  }

  sanitizeValue(value: unknown, maxChars?: number | null): unknown {
    if (typeof value === 'string') return this.sanitizeText(value, maxChars);
    if (Array.isArray(value)) return value.map((v) => this.sanitizeValue(v, maxChars));
    if (value instanceof Date) return this.sanitizeText(value.toISOString(), maxChars);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined) continue;
        out[this.sanitizeText(String(k), 200)] = this.sanitizeValue(v, maxChars);
      }
      return out;
    }
    return value;
  }

  fencePayload(payload: unknown, maxChars: number = MAX_FENCED_CHARS): string {
    const sanitized = this.sanitizeValue(payload);
    let body = typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized);
    if (body.length > maxChars) body = body.slice(0, maxChars) + ' ...[truncated]';
    body = body.replace(LEADING_TURN_INDICATOR, '$1$2 -');
    return `${this.open}\n${body}\n${this.close}`;
  }
}

export const SUGGESTION_CHIP_MAX_CHARS = 80;

export function sanitizeLabel(text: unknown, maxChars: number): string {
  let line = String(text ?? '').replace(INVISIBLE, '');
  line = line.replace(CONTROL, ' ');
  line = line.replace(WHITESPACE_RUN, ' ').trim();
  if (line.length > maxChars) line = line.slice(0, maxChars - 1).trimEnd() + '…';
  return line;
}

export function sanitizeSuggestionChips(
  chips: readonly string[],
  maxChips = 4,
  maxChars = SUGGESTION_CHIP_MAX_CHARS,
): string[] {
  const cleaned: string[] = [];
  for (const chip of chips) {
    const label = sanitizeLabel(chip, maxChars);
    if (label) cleaned.push(label);
    if (cleaned.length === maxChips) break;
  }
  return cleaned;
}

export function truncateDisplay(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = text.slice(0, maxChars - 1);
  const space = cut.lastIndexOf(' ');
  if (space > 0) cut = cut.slice(0, space);
  return cut.replace(/[\s,;:\-—–]+$/, '') + '…';
}
