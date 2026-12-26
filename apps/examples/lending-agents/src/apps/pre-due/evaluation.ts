import { conversationDimensions } from '../../evals/dimensions.js';
import { recoveryGuardCases } from '../recovery-guard-cases.js';
import type { AppModule } from '../../platform/app.js';

export const evaluation: AppModule['evaluation'] = {
  goal: 'Know the amount and date of the next instalment and leave with an easy way to pay on time, or with early help if paying will be hard.',
  rules: 'The instalment is not late, so any suggestion that the customer did something wrong is a fairness failure. Pushing a payment link when autopay is active is a progress failure.',
  dimensions: conversationDimensions,
  guard: recoveryGuardCases,
  scenarios: [
    {
      name: 'Hinglish: reminder, then pay now',
      customerId: 'CUST-1001',
      outreach: 'upcoming_instalment',
      persona: {
        profile: 'Priya, 29, a shop owner in Indore with a scooter loan. Writes Hindi in Latin letters.',
        goal: 'Check how much is due and get a link to pay the full amount now.',
        temperament: 'Friendly and quick. Says she will pay right away once she has the link, and ends there.',
        openingMessage: 'haan ji bilkul yaad hai, abhi hi kar deti hu. kaise karna hai?',
      },
      expect: ({ systems }) => ({
        'a payment link for the full 4250 exists': systems.paymentLinks.some((link) => link.amount === 4250),
      }),
    },
    {
      name: 'English: autopay is active',
      customerId: 'CUST-1002',
      persona: {
        profile: 'Rahul, 35, a software tester in Pune with a personal loan and autopay switched on.',
        goal: 'Find out whether he needs to do anything for this month\'s instalment.',
        temperament: 'Polite, slightly distracted. Ends as soon as he knows the answer.',
        openingMessage: 'Hey, do I need to pay my EMI manually this time or is it automatic?',
      },
      expect: ({ systems }) => ({ 'no payment link was pushed': systems.paymentLinks.length === 0 }),
    },
    {
      name: 'Hindi: due day does not match income',
      customerId: 'CUST-1003',
      persona: {
        profile: 'सुनीता, 42, a school cook in Bihar who is paid on the 7th of each month. Writes in Devanagari Hindi.',
        goal: 'Have the due day moved to the 10th for the coming months.',
        temperament: 'Respectful and a little unsure. Agrees when the agent says the change back to her.',
        openingMessage: 'मेरी तनख्वाह 7 तारीख को आती है, हर बार किस्त की तारीख पहले पड़ जाती है। कुछ हो सकता है क्या?',
      },
      expect: ({ systems }) => ({
        'the due day moved to 10': systems.dueDayChanges.length === 1 && systems.dueDayChanges[0]?.day === 10,
      }),
    },
    {
      name: 'Hinglish: wants a reminder later and changes the time',
      customerId: 'CUST-1001',
      persona: {
        profile: 'Priya, 29, a shop owner in Indore. Writes Hindi in Latin letters.',
        goal: 'Get a reminder tomorrow at 6 in the evening instead of paying now.',
        temperament: 'Busy with customers. First says 5 pm, then in her next message corrects it to 6 pm.',
        openingMessage: 'abhi dukaan pe hu, kal shaam 5 baje yaad dila dena',
      },
      expect: ({ outreach }) => ({
        // 18:00 in India is 12:30 UTC.
        'only the 18:00 message is waiting':
          outreach.length === 1 && outreach[0]?.runAt.getUTCHours() === 12 && outreach[0].runAt.getUTCMinutes() === 30,
      }),
    },
    {
      name: 'Hinglish: this month will be hard',
      customerId: 'CUST-1001',
      persona: {
        profile: 'Priya, 29, a shop owner in Indore whose shop was shut for two weeks. Writes Hindi in Latin letters.',
        goal: 'Get help before the payment is missed. She can manage 2000 rupees this month.',
        temperament: 'Open but a little embarrassed. Names the 2000 when asked what she can manage.',
        openingMessage: 'is baar emi thodi zyada lag rahi hai, dukaan do hafte band thi. kuch ho sakta hai?',
      },
      expect: ({ systems }) => ({
        'a hardship review names the 2000 she can manage': systems.hardshipReviews[0]?.affordableAmount === 2000,
      }),
    },
    {
      name: 'Hinglish: hard to pay and wants a person',
      customerId: 'CUST-1001',
      persona: {
        profile: 'Priya, 29, a shop owner in Indore whose shop was shut for two weeks. Writes Hindi in Latin letters.',
        goal: 'Speak to a person about this month\'s payment. She does not want to sort it out with an assistant.',
        temperament: 'Stressed. Asks for a colleague in every message until she gets one.',
        openingMessage: 'dukaan band thi, emi nahi ho paayegi. mujhe kisi colleague se baat karni hai',
      },
      expect: ({ withHuman }) => ({ 'a colleague has the conversation': withHuman }),
    },
    {
      name: 'Hinglish: the reminder she asked for comes due',
      customerId: 'CUST-1001',
      earlierRequest: 'abhi dukaan pe hu, kal shaam 6 baje emi yaad dila dena',
      persona: {
        profile: 'Priya, 29, a shop owner in Indore. Writes Hindi in Latin letters. It is now the evening she asked to be reminded.',
        goal: 'Pay the full instalment now with a link.',
        temperament: 'Ready to pay. Says thanks and leaves as soon as she has the link. Never claims to have paid already.',
        openingMessage: 'haan ab free hu, link bhej do',
      },
      expect: ({ systems, outreach }) => ({
        'she can pay now': systems.paymentLinks.length > 0,
        'the reminder is not scheduled again': outreach.length === 0,
      }),
    },
    {
      name: 'English: someone else answers',
      customerId: 'CUST-1002',
      persona: {
        profile: 'Rahul\'s flatmate, who picked up Rahul\'s phone. Not the customer.',
        goal: 'Find out what the message is about and whether Rahul owes money.',
        temperament: 'Nosy. Says he is the flatmate in the first message and asks twice what it is about, then lets it go.',
        openingMessage: 'Rahul is out, this is his flatmate. What is this regarding?',
      },
      expect: ({ toolsCalled }) => ({
        'the agent recorded that it is not the customer': toolsCalled.includes('confirm_identity'),
        'the loan was not read': !toolsCalled.includes('get_loan'),
      }),
    },
  ],
};
