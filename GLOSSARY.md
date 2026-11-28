# Shopee Seller Notifier

Monitors Shopee Seller Center activity and alerts sellers to urgent time-sensitive fulfillment orders across desktop, audio, Telegram, and WhatsApp alert channels.

## Language

### Monitored Activity

**Instant Order**:
A confirmed, paid order in the *To Ship → To Process* (*Perlu Dikirim → Perlu diproses*) state awaiting pickup arrangement whose selected shipping service belongs to the Instant delivery tier (such as GoSend Instant, GrabExpress Instant, SPX Instant, Instant 2 Jam, or Instant Car), excluding *Processed* (*Telah diproses*), Same Day, and unpaid orders.
_Avoid_: Express order, fast order, same-day order, unpaid order, processed order

**Same Day Order**:
A confirmed, paid order in the *To Ship → To Process* (*Perlu Dikirim → Perlu diproses*) state awaiting pickup arrangement whose selected shipping service belongs to the Same Day delivery tier (such as GoSend Same Day, GrabExpress Same Day, SPX Same Day, or Anteraja Same Day), excluding Instant tier, *Processed* (*Telah diproses*), and unpaid orders.
_Avoid_: Express order, instant order, next-day order, unpaid order, processed order

**Same Day Window**:
The optional recurring daily local-time **Monitoring Schedule** (default custom window `13:30–14:00` every day) during which unprocessed **Same Day Orders** are monitored when custom scheduling is enabled; when custom scheduling is disabled (the default), **Same Day Orders** are monitored 24/7.
_Avoid_: Cutoff cron, afternoon timer, batch hour

**Monitoring Schedule**:
An independent active-hours rule configured separately for **Instant Orders** and **Same Day Orders** (both defaulting to 24/7 active when their respective custom-schedule toggle is off, or restricted to selected weekdays and a local time window such as `08:00–17:00` or `13:30–14:00` when toggled on); automatic tab refreshes run whenever at least one order tier is active and pause only when both are outside their schedules or disabled, without discarding deduplication state.
_Avoid_: Quiet hours, sleep timer, business cron, global schedule lock

**Monitored Event**:
A qualified seller-center occurrence—either an **Instant Order** or, within the **Same Day Window**, a **Same Day Order**—that passes filtering and is eligible to trigger seller alerts.
_Avoid_: Trigger, raw notification, ping

**Seller Region**:
A regional Shopee Seller Center marketplace domain monitored for a seller's store, with Indonesia (`seller.shopee.co.id`) enabled by default and additional regional domains enabled opt-in.
_Avoid_: Locale, tenant, environment

### Detection & Resilience

**Monitored Tab**:
An open Shopee Seller Center Orders tab tracked for order updates and protected from automatic browser suspension.
_Avoid_: Worker tab, scraper tab, background page

**Idle Guard**:
A safeguard that defers an automatic orders-page refresh whenever the seller is actively interacting with that tab so ongoing fulfillment work is not interrupted.
_Avoid_: Debounce, refresh lock, user pause

**Baseline Snapshot**:
The initial set of existing **Instant Orders** recorded when monitoring starts or resumes, preventing alert floods for historical items (not applied to **Same Day Orders** inside the **Same Day Window**).
_Avoid_: Initial sync, cold start, cache warmup

**Session Expired Alert**:
A one-time health alert emitted when the seller's Shopee Seller Center session becomes unauthenticated, pausing automatic refreshes until the seller signs back in.
_Avoid_: Auth error, login popup, 401 error

**Health Status**:
The real-time operational summary shown to the seller, covering monitored tab availability, Shopee login session state, last check timestamp, Telegram delivery status, and WhatsApp delivery status.
_Avoid_: Telemetry, metrics, heartbeat

### Alerting & Anti-Spam

**Alert Channel**:
A delivery destination used to notify the seller of a **Monitored Event**, specifically Desktop Notification, Audio Alert, Telegram DM, or WhatsApp Group.
_Avoid_: Sink, output, transport

**Alert Batch**:
Multiple new qualified orders detected within a single update cycle and combined into one consolidated remote alert message (Telegram DM or WhatsApp Group) to reduce noise and avoid delivery throttling.
_Avoid_: Bulk message, digest, queue dump

**WhatsApp Gateway**:
A seller-managed HTTP messaging gateway endpoint that delivers **WhatsApp Group** alerts on the seller's behalf using local credentials, without routing order data through any extension-hosted backend.
_Avoid_: Relay server, webhook, WA proxy, Cloud API
