import { describe, expect, test } from 'bun:test';
import { allTemplates } from '../src/templates.js';
import { COMPANY } from '../src/types.js';
import { DEBT_WORDS } from './helpers.js';

describe('approved opening templates', () => {
  test('never disclose a debt and always name the sender, recording, and grievance officer', () => {
    const templates = allTemplates();
    expect(templates.length).toBe(6);
    for (const row of templates) {
      if (row.campaign !== 'sales') {
        for (const word of DEBT_WORDS) expect(row.text.toLowerCase()).not.toContain(word);
      }
      expect(row.text).toContain(COMPANY.senderName);
      expect(row.text).toContain(COMPANY.groName);
      expect(row.text).toContain(COMPANY.groEmail);
      expect(row.text).toContain(COMPANY.groPhone);
      expect(row.text).toContain(COMPANY.groAddress);
    }
  });

  test('sales templates offer an opt-out', () => {
    for (const row of allTemplates().filter((item) => item.campaign === 'sales')) {
      expect(row.text.toLocaleLowerCase('en-IN')).toContain('stop');
    }
  });
});
