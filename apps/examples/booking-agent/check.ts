import { openai } from '@ai-sdk/openai';
import { simulateConversation } from '@kuralle-agents/core';
import { openShop } from './agent.js';

const RUNS = 10;

async function rehearse() {
  const { diary, runtime } = openShop();
  const { transcript } = await simulateConversation({
    runtime,
    userModel: openai('gpt-6-luna'),
    persona: {
      profile: 'Asha, who commutes by bike and whose brakes squeal',
      goal: 'Book a repair on Thursday. You ask for 10 in the morning first and accept 3 in the afternoon. You are done only after the shop says that the repair is booked.',
      temperament: 'In a hurry. Sends short messages.',
    },
  });
  const passed = diary.get('thursday 15:00')?.customer === 'Asha' && diary.get('friday 11:00') === null;
  return { passed, transcript };
}

const results = await Promise.all(Array.from({ length: RUNS }, rehearse));
for (const { passed, transcript } of results) {
  if (passed) continue;
  console.log('\nFAILED');
  for (const { role, content } of transcript) console.log(`${role}: ${content}`);
}
console.log(`${results.filter(({ passed }) => passed).length} of ${RUNS} booked the right slot`);
