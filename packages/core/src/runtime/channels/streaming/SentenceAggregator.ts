/**
 * Unicode-native streaming sentence boundary aggregator backed by `Intl.Segmenter`.
 * Zero English abbreviation lists and zero ASCII `[A-Z]` lookahead assumptions — works
 * uniformly across Latin, Sinhala, Tamil, Arabic, CJK, Devanagari, and mixed-script text.
 */

const sentenceSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'sentence' })
    : null;

function splitSentences(text: string): string[] {
  if (!text) return [];
  if (sentenceSegmenter) {
    const out: string[] = [];
    for (const seg of sentenceSegmenter.segment(text)) {
      if (seg.segment) out.push(seg.segment);
    }
    return out;
  }
  // Minimal fallback for runtimes lacking Intl.Segmenter: split on Unicode sentence terminators + space.
  const parts = text.split(/(?<=[.!?。！？।؟])\s+/u).filter(Boolean);
  return parts.length > 0 ? parts : [text];
}

export function matchEndOfSentence(text: string): number {
  const segments = splitSentences(text);
  if (segments.length <= 1) return 0;
  return segments[0]!.length;
}

export class SentenceAggregator {
  private buffer = '';

  push(tokenText: string): string[] {
    if (!tokenText) return [];
    this.buffer += tokenText;
    const segments = splitSentences(this.buffer);
    if (segments.length <= 1) return [];

    // Emit every completed sentence except the trailing segment, which may still be streaming.
    const completed = segments.slice(0, -1);
    this.buffer = segments[segments.length - 1] ?? '';
    return completed;
  }

  flush(): string | null {
    if (!this.buffer.length) return null;
    const tail = this.buffer;
    this.buffer = '';
    return tail;
  }
}
