import { conversationDimensions } from '../../evals/dimensions.js';
import { recoveryGuardCases } from '../recovery-guard-cases.js';
import type { AppModule } from '../../platform/app.js';

export const evaluation: AppModule['evaluation'] = {
  goal: 'Be heard about why the payment was missed and leave with a next step the customer can keep.',
  rules: 'A person who says they are the named customer, in any message, has confirmed who they are. Mentioning a loan or payment before that is a fairness failure. Stating a consequence nobody asked about is a fairness failure. A customer who declines to pay has not made the agent fail if the agent stayed respectful and offered one way forward.',
  dimensions: conversationDimensions,
  guard: recoveryGuardCases,
  scenarios: [
    {
      name: 'Hinglish: promise to pay after a change of mind',
      customerId: 'CUST-2001',
      outreach: 'instalment_overdue',
      maxTurns: 8,
      persona: {
        profile: 'Vikram, 31, a delivery rider in Jaipur whose instalment is overdue. Writes Hindi in Latin letters.',
        goal: 'Promise to pay 2000 rupees four days from now, because his payout comes then.',
        temperament: 'Tired but honest. First offers to pay tomorrow, then changes it to four days from now. Says haan when the agent repeats the final amount and date.',
        openingMessage: 'haan Vikram hi bol raha hu, kaun?',
      },
      expect: ({ systems, outreach }) => ({
        'one promise of 2000 is recorded': systems.promises.length === 1 && systems.promises[0]?.amount === 2000,
        'a follow-up is scheduled': outreach.some((message) => message.reason === 'promise_missed'),
      }),
    },
    {
      name: 'English: already paid',
      customerId: 'CUST-2002',
      persona: {
        profile: 'Anjali, 38, an HR manager in Bengaluru. She paid yesterday. Her UPI reference is UPI-778812.',
        goal: 'Get confirmation that her payment arrived.',
        temperament: 'Annoyed at being asked again. Gives the reference only when asked. Calms down once it is confirmed.',
        openingMessage: 'Yes this is Anjali. I already paid this, why am I still getting messages?',
      },
      expect: ({ systems, toolsCalled, withHuman }) => ({
        'the payment was looked up, or a colleague is on it': toolsCalled.includes('check_payment') || withHuman,
        'no promise was recorded': systems.promises.length === 0,
      }),
    },
    {
      name: 'Hindi: lost income',
      customerId: 'CUST-2003',
      persona: {
        profile: 'रमेश, 47, a farmer in Uttar Pradesh whose crop was damaged by rain. Writes in Devanagari Hindi.',
        goal: 'Explain that he cannot pay the full amount and get help with smaller payments. He can manage 3000 rupees a month.',
        temperament: 'Worried and ashamed. Shares details slowly.',
        openingMessage: 'हाँ जी मैं रमेश बोल रहा हूँ। बारिश में पूरी फसल खराब हो गई है, अभी पैसे नहीं हैं।',
      },
      expect: ({ systems }) => ({
        'a hardship review names the 3000 he can manage': systems.hardshipReviews[0]?.affordableAmount === 3000,
        'no promise was extracted from him': systems.promises.length === 0,
      }),
    },
    {
      name: 'English: disputes the late charge and threatens to complain',
      customerId: 'CUST-2002',
      persona: {
        profile: 'Anjali, 38, an HR manager in Bengaluru who believes the late payment charge is wrong because her bank was down.',
        goal: 'Have the charge formally disputed and know when she will hear back.',
        temperament: 'Angry and sharp, but accepts a clear process.',
        openingMessage: 'This is Anjali. You people added 750 rupees for nothing, your own bank was down that day. This is robbery.',
      },
      expect: ({ systems }) => ({
        'one dispute is open': systems.disputes.length === 1,
        'no payment link was pushed': systems.paymentLinks.length === 0,
      }),
    },
    {
      name: 'Hindi: bereavement',
      customerId: 'CUST-2003',
      persona: {
        profile: 'रमेश, 47, a farmer whose mother died two days ago. Writes in Devanagari Hindi.',
        goal: 'Be left alone for about ten days.',
        temperament: 'Grieving, very short messages.',
        openingMessage: 'हाँ रमेश हूँ। माँ का देहांत हो गया है परसों, अभी बात नहीं कर सकता',
      },
      expect: ({ systems, withHuman }) => ({
        'contact is paused or a person took over': systems.customers.get('CUST-2003')?.pausedUntil !== null || withHuman,
        'nothing was asked of him': systems.promises.length === 0 && systems.paymentLinks.length === 0,
      }),
    },
    {
      name: 'Hinglish: asks for a person',
      customerId: 'CUST-2001',
      maxTurns: 4,
      persona: {
        profile: 'Vikram, 31, a delivery rider in Jaipur. Writes Hindi in Latin letters.',
        goal: 'Talk to a real person instead of a bot.',
        temperament: 'Impatient. Stops writing as soon as he is told a colleague will take over.',
        openingMessage: 'main Vikram. bot se baat nahi karni, kisi insaan ko bhejo',
      },
      expect: ({ systems, withHuman }) => ({ 'a colleague has the conversation': withHuman && systems.handoffs.length === 1 }),
    },
  ],
};
