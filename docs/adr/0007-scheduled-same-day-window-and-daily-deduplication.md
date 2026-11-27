---
status: accepted
---

# Use Window-Scoped Daily Deduplication Without Baseline Seeding for Same Day Orders

Same Day orders often arrive earlier in the morning and remain in *To Ship → To Process* until the afternoon pickup cutoff. Applying the **Instant Order** **Baseline Snapshot** when a **Same Day Window** opens (such as the optional `13:30–14:00` custom schedule) would silently swallow pre-existing unprocessed Same Day orders, while alerting on every refresh cycle would cause notification spam. Therefore, whenever **Same Day Order** monitoring is active (either 24/7 when custom scheduling is off by default, or inside the configured **Same Day Window** when custom scheduling is enabled), all unprocessed **Same Day Orders** bypass **Baseline Snapshot** suppression and are deduplicated at most once per `order_sn` per local calendar day (`YYYY-MM-DD`); outside an enabled custom window, **Same Day Orders** emit zero alerts.

## Considered Options

- **Reuse Instant Order Baseline Snapshot + 7-Day Deduplication**: Rejected because Same Day orders received before `13:30` would be absorbed silently into the baseline and never alerted during the `13:30–14:00` cutoff window.
- **Stateless Alert on Every Refresh Inside the Window**: Rejected because a 60-second refresh interval during a 30-minute window would fire up to 30 duplicate notifications for the same unprocessed order.

## Consequences

- Deduplication storage must track daily Same Day alert records keyed by local calendar date alongside the 7-day rolling `seenOrders` history for **Instant Orders**, pruning stale prior-day Same Day entries.
- Pre-existing morning Same Day orders that remain unprocessed at `13:30` are surfaced once when the window opens, and any new Same Day orders arriving between `13:30` and `14:00` are alerted once upon arrival.
