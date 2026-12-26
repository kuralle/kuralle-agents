# Lending agents on Kuralle

Three customer-facing agents for a lender, ready to connect to your systems and deploy:

| App | What it does |
|---|---|
| `pre-due` | Reminds customers of the next instalment, sends payment links, moves due days and spots trouble early |
| `post-due` | Talks with customers whose payment is late, records promises to pay, follows them up and handles disputes, hardship and payments already made |
| `sales` | Answers enquiries, checks what a customer can afford, books advisor calls, sends application links and follows up |

All three converse in English, Hindi and Hinglish, and learn from past conversations with a person approving each change. They share one codebase and deploy separately, each with its own database.

## Start in five minutes

You need Docker, an OpenAI API key and a Parasail API key.

```bash
cd apps/examples/lending-agents
cp .env.example .env          # then set OPENAI_API_KEY, PARASAIL_API_KEY and SERVICE_TOKEN
docker compose up --build --detach --wait
curl http://127.0.0.1:8082/health
```

The last command prints `{"status":"ok","app":"post-due"}`. Continue with [your first recovery conversation](docs/tutorials/first-recovery-conversation.md).

## Documentation

- **Learn:** [Your first recovery conversation](docs/tutorials/first-recovery-conversation.md)
- **Do:** [Connect your systems](docs/how-to/connect-your-systems.md), [deploy to production](docs/how-to/deploy.md), [change how an agent behaves](docs/how-to/change-agent-behaviour.md)
- **Operate:** [Approve new lessons](docs/runbooks/approve-lessons.md), [take over a conversation](docs/runbooks/take-over-a-conversation.md)
- **Look up:** [HTTP API](docs/reference/http-api.md), [systems API](docs/reference/systems-api.md), [agents and tools](docs/reference/agents-and-tools.md), [configuration and commands](docs/reference/configuration.md)
- **Understand:** [Architecture](docs/explanation/architecture.md), [how the agents learn](docs/explanation/learning.md), [recovery conduct rules](docs/explanation/conduct-rules.md)
- **Read:** [What we learned building three lending agents](https://agents.kuralle.com/blog/building-lending-agents/)
- **New to Kuralle:** [Building Agents with Kuralle 101](https://agents.kuralle.com/blog/building-agents-with-kuralle-101/)

Nimbus Finance, its customers and its grievance officer are fictional. Nothing here is legal advice.
