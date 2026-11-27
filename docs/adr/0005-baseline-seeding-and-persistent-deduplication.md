---
status: accepted
---

# Use Baseline Seeding and Persistent `order_sn` Deduplication to Prevent Alert Floods

When a seller starts Chrome or enables monitoring on an active store, Shopee immediately loads historical unpaid/to-ship orders and pre-existing unread chats; without seeding and durable state, every startup or tab refresh would trigger duplicate alert storms. We will record the first observed batch of Instant Orders and unread counts as a silent **Baseline Snapshot**, persist seen `order_sn` identifiers in `chrome.storage.local` with a 7-day rolling TTL (capped at 1,000 entries), and apply a configurable **Alert Cooldown** (default 30 seconds) on Incoming Chat alerts.

## Considered Options

- **Alert on Every Unseen Item Immediately**: Rejected because fresh installs, cleared storage, or reopened sessions with existing orders would flood Desktop and Telegram channels and erode seller trust.
- **In-Memory-Only Deduplication in Service Worker**: Rejected because Manifest V3 Service Workers terminate after ~30 seconds of inactivity, losing in-memory sets and causing duplicate alerts on every subsequent refresh.

## Consequences

- Orders already present on the first initial load before monitoring began will not fire retroactive alerts; only newly arriving `order_sn` entries trigger notifications.
- Deduplication state must be read from and persisted to `chrome.storage.local` before emitting alerts so Service Worker restarts remain idempotent.
