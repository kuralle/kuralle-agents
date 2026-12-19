import { hasQuestionMark } from '../runtime/userInput.js';
import type { ConfirmationAnswers } from '../flows/definition/types.js';

export type ConfirmVerdict = 'affirm' | 'decline' | 'ambiguous';

const AFFIRM = new Set([
  'y',
  'yes',
  'yeah',
  'yep',
  'yup',
  'ya',
  'sure',
  'ok',
  'okay',
  'okey',
  'k',
  'confirm',
  'confirmed',
  'correct',
  'right',
  'proceed',
  'done',
  'yessir',
  'affirmative',
  'ow',
  'ova',
  'hari',
  'hariyata',
  'ehenam',
  'aam',
  'aama',
  'sari',
  'seri',
  'go ahead',
  'do it',
  'book it',
  'place it',
  'place the order',
  'place my order',
  'sounds good',
  "that's right",
  'thats right',
  'that is correct',
  'please do',
  "let's do it",
  'lets do it',
  'go for it',
  'confirm the order',
  'yes please',
  'ඔව්', 'හරි', 'හා', 'හරියට', 'ஆம்', 'சரி', 'ஆமா',
]);

const DECLINE_TOKENS = new Set([
  'no',
  'nope',
  'nah',
  'na',
  'not',
  'dont',
  "don't",
  'stop',
  'cancel',
  'wait',
  'hold',
  'change',
  'edit',
  'incorrect',
  'wrong',
  'nevermind',
  'never',
  'naha',
  'nae',
  'epa',
  'epaa',
  'wenas',
  'illa',
  'illai',
  'vendam',
  'vendaam',
  'vena',
]);

const DECLINE_PHRASES = [
  'not yet',
  'hold on',
  'no thanks',
  'no thank you',
  "don't",
  'do not',
  'change it',
  'change the',
  'let me change',
  'something else',
  'go back',
];

const DECLINE_SCRIPT = ['නැහැ', 'නෑ', 'එපා', 'වෙනස්', 'இல்லை', 'வேண்டாம்', 'வேற'];

function normalize(raw: string): string {
  return raw.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.!。！]+$/u, '').trim();
}

export function parseConfirmation(raw: string, answers?: ConfirmationAnswers): ConfirmVerdict {
  const text = normalize(raw);
  if (!text || hasQuestionMark(text)) return 'ambiguous';
  if (answers) {
    const yes = answers.affirm.some(form => normalize(form) === text);
    const no = answers.decline.some(form => normalize(form) === text);
    return yes === no ? 'ambiguous' : yes ? 'affirm' : 'decline';
  }
  // A correction can veto a proposed change. Only a complete affirmative can commit it.
  if (text.split(/[,،，]/u).every(part => AFFIRM.has(part.trim()))) return 'affirm';
  const words = text.split(/[^\p{L}\p{N}\p{M}']+/u);
  if (words.some(word => DECLINE_TOKENS.has(word) || DECLINE_SCRIPT.includes(word)) ||
      DECLINE_PHRASES.some(phrase => text.includes(phrase))) return 'decline';
  return 'ambiguous';
}
