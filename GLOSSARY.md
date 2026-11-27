# Shopee Seller Notifier

Monitors Shopee Seller Center activity and alerts sellers to urgent incoming buyer messages and instant-delivery orders across desktop and Telegram alert channels.

## Language

### Monitored Activity

**Instant Order**:
A confirmed, paid order in the *To Ship → To Process* (*Perlu Dikirim → Perlu diproses*) state awaiting pickup arrangement whose selected shipping service belongs to the Instant delivery tier (such as GoSend Instant, GrabExpress Instant, SPX Instant, Instant 2 Jam, or Instant Car), excluding *Processed* (*Telah diproses*), Same Day, and unpaid orders.
_Avoid_: Express order, fast order, same-day order, unpaid order, processed order

**Incoming Chat**:
An increase in unread messages originating from a buyer conversation in Shopee Seller Center, excluding platform, promotional, or system notifications.
_Avoid_: Badge change, system alert, store notification

**Monitored Event**:
A qualified seller-center occurrence—either an **Instant Order** or an **Incoming Chat**—that passes filtering and is eligible to trigger seller alerts.
_Avoid_: Trigger, raw notification, ping

**Seller Region**:
A regional Shopee Seller Center marketplace domain monitored for a seller's store, with Indonesia (`seller.shopee.co.id`) enabled by default and additional regional domains enabled opt-in.
_Avoid_: Locale, tenant, environment

### Detection & Resilience

**Monitored Tab**:
An open Shopee Seller Center browser tab tracked for order updates or buyer chat activity and protected from automatic browser suspension.
_Avoid_: Worker tab, scraper tab, background page

**Idle Guard**:
A safeguard that defers an automatic orders-page refresh whenever the seller is actively interacting with that tab so ongoing fulfillment work is not interrupted.
_Avoid_: Debounce, refresh lock, user pause

**Baseline Snapshot**:
The initial set of existing **Instant Orders** and unread chat counts recorded when monitoring starts or resumes, preventing alert floods for historical items.
_Avoid_: Initial sync, cold start, cache warmup

**Session Expired Alert**:
A one-time health alert emitted when the seller's Shopee Seller Center session becomes unauthenticated, pausing automatic refreshes until the seller signs back in.
_Avoid_: Auth error, login popup, 401 error

**Health Status**:
The real-time operational summary shown to the seller, covering monitored tab availability, Shopee login session state, last check timestamp, and Telegram delivery status.
_Avoid_: Telemetry, metrics, heartbeat

### Alerting & Anti-Spam

**Alert Channel**:
A delivery destination used to notify the seller of a **Monitored Event**, specifically Desktop Notification, Audio Alert, or Telegram DM.
_Avoid_: Sink, output, transport

**Alert Cooldown**:
The minimum waiting window between consecutive **Incoming Chat** alerts to collapse rapid bursts of buyer messages into a single notification.
_Avoid_: Rate limit, throttle, debounce

**Alert Batch**:
Multiple new **Instant Orders** detected within a single update cycle and combined into one consolidated Telegram DM to reduce noise and avoid delivery throttling.
_Avoid_: Bulk message, digest, queue dump
