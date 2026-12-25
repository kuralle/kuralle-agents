import { describe, expect, test } from 'bun:test';
import {
  SentenceAggregator,
  matchEndOfSentence,
} from '../../src/runtime/channels/streaming/SentenceAggregator.js';

function pushAll(agg: SentenceAggregator, tokens: string[]): string[] {
  const out: string[] = [];
  for (const t of tokens) out.push(...agg.push(t));
  return out;
}

describe('matchEndOfSentence (Unicode Intl.Segmenter)', () => {
  test('detects first sentence boundary across multiple sentences', () => {
    expect(matchEndOfSentence('Hi there. How')).toBe(10);
    expect(matchEndOfSentence('How are you?')).toBe(0);
  });

  test('does not split decimal numbers mid-sentence', () => {
    expect(matchEndOfSentence('$29.99 is')).toBe(0);
    expect(matchEndOfSentence('$29.99 is the price.')).toBe(0);
  });

  test('detects sentence boundaries in non-Latin scripts (CJK, Sinhala, Tamil)', () => {
    expect(matchEndOfSentence('こんにちは。元気ですか？')).toBeGreaterThan(0);
    expect(matchEndOfSentence('ඔබට කෙසේද? මට හොඳයි.')).toBeGreaterThan(0);
    expect(matchEndOfSentence('வணக்கம்! நீங்கள் எப்படி இருக்கிறீர்கள்?')).toBeGreaterThan(0);
  });
});

describe('SentenceAggregator boundaries', () => {
  const cases: {
    name: string;
    tokens: string[];
    minEmittedBeforeFlush: number;
  }[] = [
    {
      name: 'two sentences fed whole',
      tokens: ['Hi there. How are you?'],
      minEmittedBeforeFlush: 1,
    },
    {
      name: 'two sentences fed fragmented',
      tokens: ['Hi th', 'ere. How', ' are you?'],
      minEmittedBeforeFlush: 1,
    },
    {
      name: 'decimal not split mid-sentence',
      tokens: ['$29.99 is the price.'],
      minEmittedBeforeFlush: 0,
    },
    {
      name: 'multilingual Sinhala and English mixed stream',
      tokens: ['හරි! ', 'Your order ', 'is ready.'],
      minEmittedBeforeFlush: 1,
    },
    {
      name: 'CJK fullwidth punctuation',
      tokens: ['注文を受け付けました。', '少々お待ちください。'],
      minEmittedBeforeFlush: 1,
    },
  ];

  for (const row of cases) {
    test(row.name, () => {
      const agg = new SentenceAggregator();
      const original = row.tokens.join('');
      const sentences = pushAll(agg, row.tokens);
      expect(sentences.length).toBeGreaterThanOrEqual(row.minEmittedBeforeFlush);
      expect(sentences.every((s) => s.length > 0)).toBe(true);
      const tail = agg.flush();
      expect(sentences.join('') + (tail ?? '')).toBe(original);
    });
  }

  test('flush returns trailing partial then null', () => {
    const agg = new SentenceAggregator();
    expect(agg.push('Still going')).toEqual([]);
    expect(agg.flush()).toBe('Still going');
    expect(agg.flush()).toBeNull();
  });

  test("push('') returns []", () => {
    const agg = new SentenceAggregator();
    expect(agg.push('')).toEqual([]);
  });

  test('holds single sentence until next sentence begins, then reconstructs losslessly', () => {
    const agg = new SentenceAggregator();
    expect(agg.push('Hi ')).toEqual([]);
    expect(agg.push('there.')).toEqual([]);
    const emitted = agg.push(' How');
    expect(emitted).toEqual(['Hi there. ']);
    const tail = agg.flush();
    expect(tail).toBe('How');
    expect(emitted.join('') + (tail ?? '')).toBe('Hi there. How');
  });
});
