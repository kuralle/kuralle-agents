# `@kuralle-agents/deployment`

Contracts and production adapters for publishing immutable agent artifacts, assigning weighted
releases, and pinning a thread to one agent/runtime revision pair.

The root export is workerd-safe and includes the canonical artifact schema, binder, registries,
embedded content resolver, compatibility checks, and in-memory conformance store. Platform exports:

- `@kuralle-agents/deployment/node` — persistent-volume artifact content and isolated thread workspaces;
- `@kuralle-agents/deployment/cloudflare` — D1 control plane and R2 artifact content resolver.

An artifact refers to its [Guarded Procedures](https://agents.kuralle.com/guides/procedures) by id and
version in `flows`. The host supplies the code in `bindings.procedures`, and the binder refuses an
artifact whose reference it cannot resolve.

Published versions are append-only. An active release controls assignment only for a thread without
a pin; an existing pin never follows a later release. The binder verifies artifact bytes, runtime API
compatibility, capability versions, tenant identity, workspace provisioning, and deployment trace
identity before execution.

See [the file-authored agents guide](https://agents.kuralle.com/guides/file-authored-agents) and
the [deployment guide](https://agents.kuralle.com/guides/deployment).
