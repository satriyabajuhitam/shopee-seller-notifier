# Domain Docs

How the engineering skills should consume this repository's domain documentation when exploring the codebase.

**Configured layout**: Single-context repository (root `GLOSSARY.md` + `docs/adr/`).

## Before exploring, read these

- **`GLOSSARY.md`** at the repository root, or
- **`GLOSSARY-MAP.md`** at the repository root if it exists: it points to one `GLOSSARY.md` per bounded context. Read each one relevant to the task.
- **`docs/adr/`**: read ADRs (Architecture Decision Records) that touch the area you are about to inspect or modify. In multi-context repositories, also check `src/<context>/docs/adr/` for context-scoped decisions.

If any of these files do not exist, **proceed silently**. Do not flag their absence or suggest creating them upfront. Skills like `/domain-modeling` (reached via `/grill-with-docs` and `/improve-codebase-architecture`) create them lazily when domain concepts or architectural decisions actually get resolved.

## File structure

### Single-context repository (default for almost all projects):

```text
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-event-sourced-orders.md
│   └── 0002-postgres-for-write-model.md
└── src/
```

### Multi-context repository (presence of `GLOSSARY-MAP.md` at the root):

```text
/
├── GLOSSARY-MAP.md
├── docs/adr/                          ← system-wide decisions
└── src/
    ├── ordering/
    │   ├── GLOSSARY.md
    │   └── docs/adr/                  ← context-specific decisions
    └── billing/
        ├── GLOSSARY.md
        └── docs/adr/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the exact term as defined in `GLOSSARY.md`. Do not drift to synonyms that the glossary explicitly avoids.

If the concept you need is not in the glossary yet, that is an indicator: either you are introducing vocabulary that the project does not use (reconsider), or there is an uncaptured domain concept (note it for `/domain-modeling`).

## Flag ADR conflicts

If your plan or proposal contradicts an existing ADR, surface the conflict explicitly rather than silently overriding it:

> _"Contradicts ADR-0007 (event-sourced orders), but worth reopening because..."_
