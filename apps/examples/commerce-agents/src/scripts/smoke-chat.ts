// One live conversation per surface, the same turns each vertical's README lists, straight
// through the host (no HTTP), printing the assistant text and every component. Needs a key.
//
//   bun src/scripts/smoke-chat.ts --vertical retail              # the storefront turns
//   bun src/scripts/smoke-chat.ts --vertical retail --merchant   # the portal turns
//   bun src/scripts/smoke-chat.ts --vertical travel --turns 1    # only the first turn

import { DemoHost } from '../demo/host.js';
import { resolveDemoModels } from '../demo/model.js';
import type { AgentEvent } from '../common/turn.js';
import { buildVertical, VERTICAL_NAMES, type VerticalName } from '../verticals/index.js';

const TURNS: Record<VerticalName, { storefront: string[]; portal: string[] }> = {
  retail: {
    storefront: [
      "I'm taking my partner and our 6-year-old camping for the first time next month. We need a tent — nothing too heavy to deal with, ideally under $250.",
      'Compare the top two options for me — mostly care about space and ease of setup.',
      'The family one sounds right. Add it to my cart, and remind me what returns look like just in case.',
    ],
    portal: [
      'What needs my attention this morning?',
      "Restock the ocean wall decals with enough to cover the next month at the current pace, and fix that listing's description so it covers what's been missing. Show me both before anything goes live.",
      'Looks right — approve the restock.',
      "Kids-room decor feels like it's having a moment. Pull the numbers — is the under-the-sea line really outperforming the rest of the store this month?",
      'Why did sales move over the last two weeks — which category or listings drove it, and by how much?',
    ],
  },
  travel: {
    storefront: [
      'Plan me a long weekend in Lisbon in mid-October — boutique stay, a couple of experiences, walkable neighborhood. Lay it out day by day.',
      "Compare the stay you picked against a refundable alternative — what's the price difference for flexibility?",
      "Add the refundable stay to my trip, and what does ACME Travel's cancellation window look like for it?",
    ],
    portal: [
      'Home says two stays are pacing soft. Which two, how does their October look on the calendar, and where should rates move?',
      'Ease the midweek rates by about ten percent on the two softest properties, but only for their soft October weeks. The rest of the calendar stays where it is. Show me the impact before anything goes live.',
      'That works — approve it.',
      'Now draft a shoulder-season campaign for those same two properties to go with the rate move: email to past guests, a modest budget of around $600. Stage it as a draft so I can read it first.',
      'Which of our listings are losing us bookings on the page itself? If a description is thin, tell me which one; if the pages are fine, say so and tell me where the gap really is.',
    ],
  },
  telecom: {
    storefront: [
      "I keep blowing through my data — I've bought top-ups three months running. What plans would actually fit around 15GB a month? Show them side by side.",
      'Am I eligible to upgrade my ACME Phone 4 yet? Show me what I could move to, and what the trade-in credit and early-upgrade terms would get me.',
      "Switch me to the Unlimited plan and put it in my cart — and confirm there's no fee for changing plans mid-cycle.",
    ],
    portal: [
      'Show me churn by plan across the base. Which plan is bleeding, and since when?',
      'Put a retention offer in front of the Essential lines that keep buying top-ups: a month of Plus 15GB at the Essential price if they move up. Stage it as a campaign to that cohort, app push, $1,500. Show me the draft before anything goes out.',
      "That's fine — apply it.",
      "Stock check while I'm here. Whatever device the alerts are flagging, stage a restock sized from its sell-through so we're covered for the next month. Preview first.",
      "Where did last week's net adds come from against the week before? Put gross adds, deacts, port-ins and port-outs on one card and tell me what moved.",
    ],
  },
  entertainment: {
    storefront: [
      'I want two tickets to The Headliner show on the Friday night — somewhere with actual seats, not the pit. What are my tier options, all-in, and where do they put me in the room?',
      "Before I commit — break down exactly what the lower bowl price is made of. What's the face value and what are the fees?",
      'OK, hold two lower bowl tickets for me while I find my card.',
    ],
    portal: [
      'How is the Friday Headliner show pacing against comparable events?',
      "Release sixty of the promoter-hold seats on the Upper Terrace so they're on sale for the final stretch. Show me the release before it goes live.",
      'Good — apply the release.',
      "While we're on that tier: tag the Upper Terrace listing 'almost gone' and take its price up 15% for the final push. Stage both and show me before anything goes live.",
      'Which shows sold the most tickets this week, and how does each compare with the week before? Put it on a card.',
    ],
  },
};

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const verticalName = (flag('--vertical') ?? 'retail') as VerticalName;
if (!VERTICAL_NAMES.includes(verticalName)) {
  console.error(`--vertical must be one of ${VERTICAL_NAMES.join(', ')}`);
  process.exit(2);
}
const merchant = args.includes('--merchant');
const turnLimit = Number(flag('--turns') ?? Infinity);

const models = resolveDemoModels();
const vertical = buildVertical(verticalName, models);
const host = new DemoHost({ vertical, models });
await host.start();
console.log(`${vertical.title} · ${merchant ? 'portal' : 'storefront'} · ${models.provider} ${merchant ? models.ids.merchant : models.ids.shopping}`);

const turns = (merchant ? TURNS[verticalName].portal : TURNS[verticalName].storefront).slice(0, turnLimit);
const record = merchant ? host.merchantSessions.start(vertical.merchant.identity.merchantId) : host.sessions.start('demo-user');

function report(event: AgentEvent): void {
  switch (event.type) {
    case 'text_delta':
      process.stdout.write(String(event.data.text));
      break;
    case 'tool_call':
      console.log(`\n  → ${event.data.tool}${event.data.label ? ` (${event.data.label})` : ''} ${JSON.stringify(event.data.input).slice(0, 160)}`);
      break;
    case 'tool_result':
      if (event.data.status !== 'ok') console.log(`  ✗ ${event.data.tool} ${event.data.status}${event.data.reason ? ` [${event.data.reason}]` : ''}: ${String(event.data.summary).slice(0, 200)}`);
      break;
    case 'ui':
      console.log(`\n  [ui:${event.data.component}] ${JSON.stringify(event.data.payload).slice(0, 220)}`);
      break;
    case 'cart_update':
    case 'change_update':
    case 'paused':
      console.log(`\n  [${event.type}] ${JSON.stringify(event.data).slice(0, 220)}`);
      break;
    case 'turn_complete': {
      const usage = event.data.usage as Record<string, number>;
      console.log(`\n  (${event.data.stop_reason}; ${event.data.elapsed_ms} ms; input ${usage.input_tokens ?? 0}, cached ${usage.cache_read_input_tokens ?? 0}, output ${usage.output_tokens ?? 0})`);
      break;
    }
    case 'error':
      console.log(`\n  !! ${event.data.message}`);
      break;
    default:
      break;
  }
}

for (const [index, turn] of turns.entries()) {
  console.log(`\n=== turn ${index + 1}: ${turn}\n`);
  const events = merchant ? host.merchantTurn(record, turn) : host.storefrontTurn(record, turn);
  for await (const event of events) report(event);
  // The reference's third portal turn is refused until the change is approved on its card.
  if (merchant && index === 1) {
    const { call } = await host.merchantCall(record);
    for (const changeId of Object.keys(call.state.seen_changes)) {
      const response = await host.changeAction(record, changeId, 'apply_change');
      console.log(`\n  [portal approve ${changeId}] ${(await response.text()).slice(0, 200)}`);
    }
  }
}
await vertical.shopping.memory.settled();
await vertical.merchant.memory.settled();
console.log('\nsmoke complete');
