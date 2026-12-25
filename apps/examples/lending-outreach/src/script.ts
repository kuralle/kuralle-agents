export type Script = 'devanagari' | 'latin';

/** The script most letters use, by Unicode code point. Undefined for text such as "1988 4821". */
export function scriptOf(text: string): Script | undefined {
  let devanagari = 0;
  let latin = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code >= 0x0900 && code <= 0x097f) devanagari += 1;
    else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) latin += 1;
  }
  if (devanagari === latin) return undefined;
  return devanagari > latin ? 'devanagari' : 'latin';
}

/** Our opening message may be in Hindi, and models copy its script. This states the customer's own. */
export function scriptInstruction(customerMessages: string[]): string {
  const script = customerMessages.map(scriptOf).filter((found) => found !== undefined).at(-1);
  if (script === 'devanagari') return 'The customer writes in Devanagari. Write this reply in Hindi, in Devanagari.';
  if (script === 'latin') {
    return 'The customer writes in Latin letters. Write every word of this reply in Latin letters, with no Devanagari at all: English if they wrote English, Hinglish if they wrote Hindi words.';
  }
  return '';
}
