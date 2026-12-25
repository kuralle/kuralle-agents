import { COMPANY, type Campaign, type Language } from './types.js';

const GRO_EN =
  `For a complaint, contact our Grievance Redressal Officer ${COMPANY.groName}, ` +
  `${COMPANY.groEmail}, ${COMPANY.groPhone}, ${COMPANY.groAddress}.`;

const GRO_HI =
  `शिकायत के लिए हमारे शिकायत निवारण अधिकारी ${COMPANY.groName} से संपर्क करें — ` +
  `${COMPANY.groEmail}, ${COMPANY.groPhone}, ${COMPANY.groAddress}.`;

const COLLECTIONS_EN =
  `Hello, this is ${COMPANY.senderName} from ${COMPANY.name} ${COMPANY.senderRole} ` +
  `(${COMPANY.senderPhone}, ${COMPANY.senderEmail}). We are writing about your account with us. ` +
  `This conversation is recorded. Reply here to talk, tell us hours to avoid, or ask us to stop. ` +
  GRO_EN;

const COLLECTIONS_HI =
  `नमस्ते, मैं ${COMPANY.senderName} हूँ, ${COMPANY.name} ${COMPANY.senderRole} से ` +
  `(${COMPANY.senderPhone}, ${COMPANY.senderEmail})। हम आपके हमारे यहाँ के खाते के बारे में लिख रहे हैं। ` +
  `यह बातचीत रिकॉर्ड होती है। आप यहीं उत्तर दे सकते हैं, कुछ समय संपर्क न करने के लिए कह सकते हैं, या हमें रोकने के लिए कह सकते हैं। ` +
  GRO_HI;

const SALES_EN =
  `Hello, this is ${COMPANY.senderName} from ${COMPANY.name} (${COMPANY.senderPhone}, ${COMPANY.senderEmail}). ` +
  `We are writing about a loan offer that may suit you. This conversation is recorded. ` +
  `Reply STOP if you do not want marketing messages from us. ` +
  GRO_EN;

const SALES_HI =
  `नमस्ते, मैं ${COMPANY.senderName} हूँ, ${COMPANY.name} से (${COMPANY.senderPhone}, ${COMPANY.senderEmail})। ` +
  `हम एक ऋण प्रस्ताव के बारे में लिख रहे हैं जो आपके काम का हो सकता है। यह बातचीत रिकॉर्ड होती है। ` +
  `मार्केटिंग संदेश न चाहें तो STOP लिखें। ` +
  GRO_HI;

const TEMPLATES: Record<Campaign, Record<Language, string>> = {
  pre_due: { en: COLLECTIONS_EN, hi: COLLECTIONS_HI },
  post_due: { en: COLLECTIONS_EN, hi: COLLECTIONS_HI },
  sales: { en: SALES_EN, hi: SALES_HI },
};

export function openingTemplate(campaign: Campaign, language: Language): string {
  return TEMPLATES[campaign][language];
}

export function allTemplates(): Array<{ campaign: Campaign; language: Language; text: string }> {
  const rows: Array<{ campaign: Campaign; language: Language; text: string }> = [];
  for (const campaign of Object.keys(TEMPLATES) as Campaign[]) {
    for (const language of Object.keys(TEMPLATES[campaign]) as Language[]) {
      rows.push({ campaign, language, text: TEMPLATES[campaign][language] });
    }
  }
  return rows;
}
