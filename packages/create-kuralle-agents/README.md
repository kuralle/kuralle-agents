# create-kuralle-agents

Scaffold a new [Kuralle](https://agents.kuralle.com) project from a template.

Kuralle is a TypeScript framework for building conversational AI agents with structured
flows, routing, and durable tool execution, built on the Vercel AI SDK.

## Usage

```bash
npm create kuralle-agents@latest
```

That starts an interactive picker: choose a template, name the directory, and the project
is written and ready to install.

Skip the picker by naming both up front:

```bash
npm create kuralle-agents@latest my-agent --template nextjs-chatbot
```

| Argument | Description |
|---|---|
| `[dir]` | Directory to create the project in. Prompted for when omitted. |
| `-t`, `--template <id>` | Template to scaffold. Prompted for when omitted. |
| `-h`, `--help` | Print usage and exit. |

## Templates

This CLI downloads the manifest and templates from the same
[starter revision](https://github.com/kuralle/starter/tree/bd5e67a737a5aa458939118d6eb2447a6281742c).
Starter projects have their own dependency versions. For example, the Next.js starter
uses Kuralle 0.6 and AI SDK 6. Check the generated `package.json` before upgrading.

## What you get

The scaffolded project depends on the published `@kuralle-agents/*` packages — it is a normal
application, not a fork of the framework. Install and run it with your usual package manager.

## Links

- [Documentation](https://agents.kuralle.com)
- [GitHub](https://github.com/kuralle/kuralle-agents)

## License

Apache-2.0
