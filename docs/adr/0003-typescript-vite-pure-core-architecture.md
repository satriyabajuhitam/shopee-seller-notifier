---
status: accepted
---

# Use TypeScript, Vite, and Pure-Core Separation for Isolated Testability

Shopee's internal payloads are volatile and extension regressions (duplicate alert storms, missed Instant Orders, broken Telegram retries) are costly and slow to reproduce manually in a live Seller Center session. We will build the extension with strict TypeScript, Vite (emitting a load-unpacked MV3 `dist/` bundle), and Vitest, strictly isolating pure domain modules (payload parsing, Instant Order filtering, deduplication, cooldown, Telegram formatting) from Chrome runtime adapters.

## Considered Options

- **Plain Vanilla JavaScript without Build Step**: Rejected because lack of static typing and boundary schema validation makes fragile Shopee payload parsing and state transitions error-prone and difficult to refactor safely.

## Consequences

- Pure core modules can be thoroughly unit-tested in Node via Vitest without launching Chrome or logging into Shopee Seller Center.
- Requires a lightweight `npm run build` step to produce the `dist/` directory for loading unpacked in Chrome.
