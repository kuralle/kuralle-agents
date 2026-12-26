# Booking agent (Pedal Works)

The finished code from [Building Agents with Kuralle 101](https://agents.kuralle.com/blog/building-agents-with-kuralle-101/): the front desk of a bike repair shop, which books a repair only after the customer has seen the details and replied.

| File | What it holds |
| --- | --- |
| `agent.ts` | A tool that lists free slots, and a guarded procedure that books one |
| `chat.ts` | A terminal chat that prints every tool call |
| `agent.test.ts` | A scripted model that tries to book too early, and to book a taken slot |
| `check.ts` | Ten simulated customers, checked against the shop's diary |

## Run it

From the repository root:

```bash
bun install
bun run build:packages
cd apps/examples/booking-agent
cp .env.example .env     # then set OPENAI_API_KEY
bun run chat
```

Checks:

```bash
bun run test             # no API key needed
bun run rehearse         # live models, about half a minute
```

The diary lives in memory. The tutorial lists [what to add before real customers use it](https://agents.kuralle.com/blog/building-agents-with-kuralle-101/#before-real-customers-use-it).
