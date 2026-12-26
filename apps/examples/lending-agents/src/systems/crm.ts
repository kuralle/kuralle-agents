import { z } from 'zod';
import type { ApiClient } from '../platform/api-client.js';

const leadSchema = z.object({
  leadId: z.string(),
  interest: z.string(),
  source: z.string(),
  marketingConsent: z.boolean(),
  stage: z.enum(['new', 'qualified', 'application_sent', 'applied', 'not_interested']),
});
const productSchema = z.object({
  productId: z.string(),
  name: z.string(),
  suitedTo: z.string(),
  minimumAmount: z.number().int(),
  maximumAmount: z.number().int(),
  annualRatePercent: z.object({ from: z.number(), to: z.number() }),
  tenureMonths: z.object({ from: z.number().int(), to: z.number().int() }),
  processingFee: z.string(),
  documents: z.array(z.string()),
});
const eligibilitySchema = z.object({
  result: z.enum(['likely', 'needs_review', 'unlikely']),
  explanation: z.string(),
  indicativeMonthlyInstalment: z.number().int().nullable(),
  indicativeTotalRepayment: z.number().int().nullable().describe('All instalments together, without the processing fee'),
  indicativeAnnualRatePercent: z.number().nullable(),
});
const amountSchema = z.object({ amount: z.number().int().nullable(), indicativeAnnualRatePercent: z.number(), explanation: z.string() });
const slotSchema = z.object({ slotId: z.string(), date: z.string(), time: z.string() });
const bookingSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('booked'), reference: z.string(), date: z.string(), time: z.string() }),
  z.object({ outcome: z.literal('unavailable'), reason: z.string() }),
]);
const linkSchema = z.object({ url: z.string(), expiresOn: z.string() });

export type Product = z.infer<typeof productSchema>;
export interface EligibilityRequest {
  productId: string;
  amount: number;
  tenureMonths: number;
  monthlyIncome: number;
  employment: string;
}

export interface CrmSystem {
  lead(leadId: string): Promise<z.infer<typeof leadSchema>>;
  products(): Promise<Product[]>;
  checkEligibility(leadId: string, request: EligibilityRequest): Promise<z.infer<typeof eligibilitySchema>>;
  /** The largest amount whose indicative instalment stays within `monthlyInstalment`. */
  amountForInstalment(productId: string, monthlyInstalment: number, tenureMonths: number): Promise<z.infer<typeof amountSchema>>;
  advisorSlots(): Promise<z.infer<typeof slotSchema>[]>;
  bookAdvisorCall(leadId: string, slotId: string): Promise<z.infer<typeof bookingSchema>>;
  createApplicationLink(leadId: string, productId: string): Promise<z.infer<typeof linkSchema>>;
  markNotInterested(leadId: string, reason: string, key: string): Promise<void>;
}

export function createCrmSystem(api: ApiClient): CrmSystem {
  const lead = (leadId: string) => `/leads/${encodeURIComponent(leadId)}`;
  return {
    lead: (leadId) => api.get(lead(leadId), leadSchema),
    products: () => api.get('/loan-products', z.array(productSchema)),
    checkEligibility: (leadId, request) =>
      api.post(`${lead(leadId)}/eligibility-checks`, request, `eligibility:${leadId}:${JSON.stringify(request)}`, eligibilitySchema),
    amountForInstalment: (productId, monthlyInstalment, tenureMonths) =>
      api.get(
        `/loan-products/${encodeURIComponent(productId)}/amount-for-instalment?${new URLSearchParams({
          monthlyInstalment: String(monthlyInstalment),
          tenureMonths: String(tenureMonths),
        })}`,
        amountSchema,
      ),
    advisorSlots: () => api.get('/advisor-slots', z.array(slotSchema)),
    bookAdvisorCall: (leadId, slotId) =>
      api.post(`${lead(leadId)}/advisor-calls`, { slotId }, `advisor-call:${leadId}:${slotId}`, bookingSchema),
    createApplicationLink: (leadId, productId) =>
      api.post(`${lead(leadId)}/application-links`, { productId }, `application:${leadId}:${productId}`, linkSchema),
    markNotInterested: async (leadId, reason, key) => {
      await api.post(`${lead(leadId)}/stage`, { stage: 'not_interested', reason }, key, leadSchema);
    },
  };
}
