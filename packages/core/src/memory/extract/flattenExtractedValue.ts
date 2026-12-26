/**
 * Reduces a stored extracted value to the lexically-scorable strings inside it.
 *
 * - **Bare array** → one entry per item: strings verbatim, anything else as JSON.
 * - **Object** → one entry per top-level key. A string-array field spreads to
 *   one `key: item` entry per item, not one combined blob.
 * - **Bare scalar** (string, number, boolean) → one entry. A schema of
 *   `z.string()` is legal for an extractor, and without this it flattened to
 *   nothing — stored, and permanently unsearchable.
 * - Anything else under a key → one `key: JSON.stringify(value)` line.
 * - `null` and `undefined`, at any of these places → nothing: they record that nothing is known.
 *
 * The key prefix earns its place beyond labelling: a field like
 * `allergies: string[]` may hold bare allergen names ("shellfish") with no word
 * relating them to "allergy" at all, so the field name is often the only text
 * in the corpus a query about the concept can match.
 *
 * The built-in facts extractor stores `{ facts: string[] }` — an object, not a
 * bare array — so search sees `facts: <item>`. `preloadMemoryContext` flattens
 * the inner array instead and sees `<item>`: every fact is a full sentence, and
 * the prefix would only spend prompt tokens. Scores can therefore differ
 * slightly between the two paths on that slug.
 */
export function flattenExtractedValue(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== null && item !== undefined)
      .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)));
  }
  if (value && typeof value === 'object') {
    const entries: string[] = [];
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (val === null || val === undefined) continue;
      if (Array.isArray(val) && val.every((item) => typeof item === 'string')) {
        for (const item of val as string[]) {
          entries.push(`${key}: ${item}`);
        }
      } else {
        entries.push(`${key}: ${JSON.stringify(val)}`);
      }
    }
    return entries;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return [String(value)];
  }
  return [];
}
