# Spec: Shopee Seller Notifier

Domain: shopee-seller-notifier
Status: ready-for-agent

## Context & Motivation

Shopee sellers fulfilling Instant delivery orders face strict pickup arrangement SLA windows (often under one hour) and buyers expect rapid responses to pre-purchase and fulfillment messages in Shopee Seller Center. Missing an **Instant Order** or an **Incoming Chat** while working in another application or browser window leads to SLA breaches, order cancellations, and lower seller ratings.

Shopee Seller Notifier is a privacy-first Manifest V3 (MV3) Chrome extension that monitors authenticated Shopee Seller Center **Monitored Tabs** and delivers immediate, deduplicated seller notifications across three **Alert Channels**: Desktop Notification, Offscreen Audio Alert, and direct Telegram Bot DM. To remain resilient against Shopee's anti-fraud request signing and volatile CSS class names without introducing any external backend server, the architecture enforces:

- **Hybrid Detection (ADR-0001)**: Passive `MAIN`-world `fetch`/`XHR` response interception bridged via protocol-tagged `window.postMessage` to an `ISOLATED`-world script, combined with `chrome.alarms`-scheduled controlled auto-refresh on open Orders tabs (protected with `autoDiscardable: false` and an **Idle Guard**) plus a lightweight DOM fallback.
- **Direct Local-First Telegram Delivery (ADR-0002)**: Direct `fetch` from the MV3 Service Worker to `https://api.telegram.org/bot<TOKEN>/sendMessage`, keeping Bot Token and Chat ID strictly inside `chrome.storage.local` (never `chrome.storage.sync`) and strictly excluding buyer PII from extracted events and outbound payloads.
- **Pure-Core Separation & Testability (ADR-0003)**: Strict TypeScript, Vite multi-entry build emitting an unpacked-ready `dist/` directory, Zod boundary validation on all untrusted network/DOM/storage inputs, and Vitest test suites targeting pure core modules with zero browser dependency.
- **Offscreen Audio Playback (ADR-0004)**: Built-in urgent and soft audio assets played via `chrome.offscreen` (`AUDIO_PLAYBACK`) with per-event volume and repeat controls.
- **Baseline Snapshot & Durable Deduplication (ADR-0005)**: Silent initial **Baseline Snapshot** seeding, write-before-emit persistent `order_sn` deduplication in `chrome.storage.local` (7-day rolling TTL, 1,000-entry cap), and configurable **Incoming Chat** **Alert Cooldown**.
- **Frameworkless UI Surfaces (ADR-0006)**: Vanilla HTML, modern CSS, and strict TypeScript split between a fast Popup (**Health Status**, quick toggles, test actions) and a dedicated Options page (credentials, intervals, audio controls, opt-in **Seller Regions**, diagnostic log).

## Architectural Seams & Testing Strategy

This is a **greenfield domain** (`docs/specs/shopee-seller-notifier/spec.md` does not yet exist and no `src/` implementation exists yet). Every module seam declared below is a **Greenfield Public Module Interface Contract** requiring vertical slice scaffolding (package manifest, strict `tsconfig.json`, Vite MV3 multi-entry config, Vitest harness, `manifest.json`) in Ticket 01 (`[SEAM-02]`). File ownership is intentionally partitioned into disjoint modules across `src/core/`, `src/adapters/`, `src/content/`, `src/background/`, `src/offscreen/`, `src/ui/popup/`, and `src/ui/options/` to enable parallel ticket execution without merge collisions (`[SEAM-03]`):

| Architectural Layer | Public File Seam | Contract Status | Contract Responsibility & Highest Public Test Seam |
| :--- | :--- | :--- | :--- |
| **Core Contracts & Config** | `src/core/contracts.ts`, `src/core/config.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Canonical Zod schemas (`MonitoredEvent`, `InstantOrderEvent`, `IncomingChatEvent`, `ExtensionConfig`, `HealthStatus`, `DiagnosticLogEntry`, `SellerRegionId`), default values, numeric/credential bounds enforcement, and secret-redaction helpers. Tested via Vitest at public schema/config parse entrypoints. |
| **Shopee Payload & DOM Parser** | `src/core/shopee-parser.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Pure functions `parseInterceptedPayload(envelope)` and `parseDomFallbackSnapshot(snapshot)` transforming untrusted JSON/DOM observations into typed `MonitoredEvent[]` or unauthenticated session signals while stripping all buyer PII. Tested via Vitest with realistic Shopee fixture payloads and mutated/malformed edge payloads. |
| **Deduplication & Cooldown Engine** | `src/core/dedup-engine.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Pure stateful transition functions `evaluateOrdersBatch(state, orders, nowMs)` and `evaluateChatObservation(state, chat, config, nowMs)` implementing **Baseline Snapshot** seeding, 7-day TTL / 1,000-entry `order_sn` pruning, and **Alert Cooldown** gating. Tested via Vitest with deterministic clocks (`nowMs`). |
| **Alert Policy & Formatter** | `src/core/alert-policy.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Pure functions `decideAlertDispatch(events, context, config)` and `formatTelegramMessage(batch, regionBaseUrl)` implementing active-tab chat suppression (with override), always-on Instant Order routing, **Alert Batch** coalescing, Desktop notification descriptors, and PII-free Telegram copy. Tested via Vitest. |
| **Telegram Bot Client** | `src/core/telegram-client.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Pure/injected-`fetch` functions `sendTelegramMessage(request, fetchImpl)` and `classifyTelegramFailure(status, body, attempt)` enforcing direct API delivery, fail-fast on HTTP `400`/`401`/`403`, and bounded 3-attempt retry schedules honoring `retry_after`. Tested via Vitest with stubbed `fetch`. |
| **Chrome MV3 Runtime Adapters** | `src/adapters/chrome-storage.ts`, `src/adapters/chrome-tabs.ts`, `src/adapters/chrome-alarms.ts`, `src/adapters/chrome-notifications.ts`, `src/adapters/chrome-offscreen.ts`, `src/adapters/chrome-permissions.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Thin typed wrappers isolating Chrome extension APIs behind explicit TypeScript interfaces so coordinator and UI tests inject fakes at public boundaries without mocking private internals. |
| **Content Scripts (MAIN & ISOLATED)** | `src/content/main-intercept.ts`, `src/content/isolated-bridge.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | `MAIN`-world passive `fetch`/`XHR` response hook emitting protocol-tagged `window.postMessage` envelopes; `ISOLATED`-world origin/tag gate, lightweight DOM fallback observer, and **Idle Guard** interaction reporter (`click`, `keydown`, `scroll`). |
| **Tab Refresh Coordinator** | `src/background/tab-refresh-coordinator.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Manages **Monitored Tab** registry, `autoDiscardable: false` protection, **Idle Guard** deferral, jittered `chrome.alarms` Orders refresh scheduling, closed-tab cleanup, and missing-tab warning state via injected Chrome adapters. |
| **Event & Session Pipeline** | `src/background/event-pipeline.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Per-**Seller Region** serialized ingestion queue coordinating **Baseline Snapshot** seeding, write-before-emit `chrome.storage.local` persistence, **Session Expired Alert** state machine and recovery, **Alert Channel** dispatch, and bounded **Health Status** / diagnostic log updates. |
| **Telegram Retry Dispatcher** | `src/background/telegram-dispatcher.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Persists pending Telegram delivery jobs in `chrome.storage.local`, schedules `chrome.alarms` bounded 3-attempt retries (honoring `retry_after`), executes fail-fast on `400`/`401`/`403`, and updates redacted Telegram **Health Status**. |
| **Desktop Notification Router** | `src/background/notification-router.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Emits Desktop Notifications and handles click routing: focuses Chrome window, activates matching **Monitored Tab**, opens default **Seller Region** URL when no matching tab remains, and clears the notification. |
| **MV3 Service Worker Entrypoint** | `src/background/service-worker.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Thin MV3 lifecycle entrypoint binding Chrome listeners (`runtime.onMessage`, `alarms.onAlarm`, `tabs.*`, `notifications.onClicked`, `storage.onChanged`) to the four background coordinators above. |
| **Offscreen Audio Player** | `src/offscreen/offscreen.html`, `src/offscreen/audio-player.ts`, `public/audio/instant-order.wav`, `public/audio/incoming-chat.wav` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Offscreen `AUDIO_PLAYBACK` document and typed playback controller playing distinct built-in urgent/soft audio assets with per-event volume (`0–100%`) and repeat count (`1–5`). |
| **Frameworkless Popup UI** | `src/ui/popup/popup.html`, `src/ui/popup/popup.css`, `src/ui/popup/popup.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Fast Popup dashboard (Master On/Off, per-event toggles, real-time **Health Status**, quick open Orders, separate test buttons, Options link) communicating exclusively via typed runtime messages and `chrome.storage.local`. |
| **Frameworkless Options UI** | `src/ui/options/options.html`, `src/ui/options/options.css`, `src/ui/options/options.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | Dedicated Options management page (masked Bot Token + reveal toggle, Chat ID, Test Telegram, refresh/Idle Guard/cooldown settings, audio controls + preview, opt-in **Seller Regions**, 20-entry diagnostic log). |
| **Build & Manifest** | `manifest.json`, `vite.config.ts` | Greenfield Public Module Interface Contract (Ticket 01 scaffold) | MV3 manifest declaring permissions (`alarms`, `notifications`, `offscreen`, `storage`, `tabs`, `scripting`), default `host_permissions` (`https://seller.shopee.co.id/*`, `https://api.telegram.org/*`), `optional_host_permissions` for regional **Seller Regions**, and Vite multi-entry build emitting Load-Unpacked `dist/`. |

**Testing Rules**:
- All unit and integration tests exercise exported public module boundaries (`src/core/*`, `src/background/*` coordinators accepting adapter interfaces, `src/content/*` message/DOM handlers, `src/ui/*` controllers with DOM/adapter doubles); mocking private internal helpers is strictly prohibited (`[SEAM-01]`).
- `tsc --noEmit`, `vitest run`, and `vite build` MUST exit 0 for every verified slice.

## Requirements

### Requirement: Configuration Schema, Local Credential Isolation & Seller Region Permissions
The `src/core/config.ts`, `src/core/contracts.ts`, `manifest.json`, and `src/adapters/chrome-permissions.ts` modules MUST validate all stored configuration through strict Zod schemas, enforce safe numeric bounds (`refreshIntervalSeconds` in `30–600`, `idleGuardSeconds` in `0–300`, `chatCooldownSeconds` in `0–300`, audio volumes in `0–100`, audio repeat counts in `1–5`), validate Telegram credential format when provided, store Telegram credentials exclusively in `chrome.storage.local` (never `chrome.storage.sync`), enable Indonesia (`https://seller.shopee.co.id/*`) and `https://api.telegram.org/*` as default `host_permissions`, and support additional regional **Seller Regions** (`.com.my`, `.sg`, `.co.th`, `.vn`, `.ph`, `.tw`, `.com.br`) strictly via opt-in `optional_host_permissions`.

#### Scenario: [CONF-01] Load validated defaults on fresh extension initialization
- GIVEN `chrome.storage.local` contains no previously saved configuration
- WHEN the configuration loader resolves active settings through `src/core/config.ts`
- THEN it returns a schema-validated default configuration with monitoring enabled, Indonesia (`seller.shopee.co.id`) active, Orders refresh interval set to `60` seconds (minimum `30` seconds), **Idle Guard** window set to `30` seconds, **Incoming Chat** **Alert Cooldown** set to `30` seconds, active-tab chat override disabled, and audio repeats set to `2` for **Instant Order** and `1` for **Incoming Chat**
- AND all **Alert Channels** default to Desktop Notification enabled, Audio Alert enabled (volume `80`%), and Telegram DM disabled until Bot Token and Chat ID are configured.

#### Scenario: [CONF-02] Grant opt-in host permission for an additional Seller Region
- GIVEN the seller operates an additional store on `seller.shopee.com.my`
- WHEN the seller enables Malaysia (`https://seller.shopee.com.my/*`) in the Options page
- THEN the permissions adapter requests `optional_host_permissions` for `https://seller.shopee.com.my/*`
- AND upon user grant, `seller.shopee.com.my` is persisted in the enabled **Seller Regions** list, dynamic `MAIN`/`ISOLATED` content scripts are registered for that origin, and it is monitored using the same detection pipeline as `seller.shopee.co.id`.

#### Scenario: [ERR-CONF-01] Reject out-of-range settings and corrupted storage schemas
- GIVEN `chrome.storage.local` contains a tampered or corrupted configuration object with `refreshIntervalSeconds: 5`, `instantOrderVolume: 150`, and `chatCooldownSeconds: -10`
- WHEN the configuration loader parses the stored object via Zod
- THEN invalid fields are rejected rather than passed downstream to `chrome.alarms` or audio playback
- AND safe schema-validated fallback defaults (`refreshIntervalSeconds: 60`, `instantOrderVolume: 80`, `chatCooldownSeconds: 30`) are applied while recording a schema-recovery diagnostic entry.

#### Scenario: [ERR-CONF-02] Reject malformed Telegram credentials and out-of-range audio repeat counts
- GIVEN an incoming configuration update supplies a malformed Bot Token (`"not-a-valid-token with spaces"`), a non-numeric/empty Chat ID (`"abc invalid"`), or `instantOrderRepeats: 0` (or `10`)
- WHEN `src/core/config.ts` validates the configuration payload
- THEN validation fails with explicit per-field errors without persisting the malformed values
- AND the Bot Token raw string is never echoed into diagnostic logs.

#### Scenario: [EDGE-CONF-01] Keep Telegram Bot Token and Chat ID strictly isolated to `chrome.storage.local`
- GIVEN the seller saves a Telegram Bot Token and Chat ID in the Options page
- WHEN the storage adapter persists the updated configuration
- THEN the Bot Token and Chat ID are written exclusively to `chrome.storage.local`
- AND zero calls are made to `chrome.storage.sync` for credentials or any other secret material.

#### Scenario: [EDGE-CONF-02] Handle denied or revoked optional Seller Region permissions cleanly
- GIVEN the seller requests enabling Malaysia (`https://seller.shopee.com.my/*`) and denies Chrome's permission prompt (or later revokes it in Chrome extension settings)
- WHEN `src/adapters/chrome-permissions.ts` reconciles granted origins
- THEN `seller.shopee.com.my` is excluded from active **Seller Regions** and no content scripts are registered for it
- AND default Indonesia (`seller.shopee.co.id`) monitoring continues uninterrupted.

### Requirement: Instant Order Detection, Tier Filtering & PII-Free Extraction
The `src/core/shopee-parser.ts` module MUST parse untrusted intercepted Shopee Seller Center network responses (and lightweight DOM fallback snapshots when API response shapes shift) to emit typed **Instant Order** **Monitored Events** strictly for confirmed paid orders in *Perlu Dikirim -> Perlu diproses* (`type=toship&source=to_process`) awaiting pickup arrangement whose shipping service belongs to the Instant delivery tier (`GoSend Instant`, `GrabExpress Instant`, `SPX Instant`, `Instant 2 Jam`, `Instant Car` — matched case-insensitively), strictly excluding *Telah diproses* (`processed`), *Same Day*, and *Belum Bayar* (`unpaid`) orders, and NEVER extracting or emitting buyer PII (phone numbers or street addresses).

#### Scenario: [ORD-01] Parse a qualified Instant Order from an intercepted network response without buyer PII
- GIVEN an intercepted Shopee Seller Center Orders API JSON payload for `type=toship&source=to_process` contains a paid order `order_sn: "261127D3T4TA0C"` awaiting pickup arrangement with shipping service `"GoSend Instant"`, pickup SLA text `"Atur pickup dalam 58m 36d"`, item summary `"Kopi Arabika 250g (x2)"`, and raw buyer fields `buyer_phone: "+628123456789"` and `shipping_address: "Jl. Sudirman No. 10"`
- WHEN `parseInterceptedPayload` validates and parses the payload
- THEN it emits a typed `InstantOrderEvent` containing `orderSn: "261127D3T4TA0C"`, `shippingService: "GoSend Instant"`, `pickupSla: "Atur pickup dalam 58m 36d"`, and `itemSummary: "Kopi Arabika 250g (x2)"`
- AND the emitted event object contains neither `buyer_phone` nor `shipping_address` nor any buyer phone/address string anywhere in its fields.

#### Scenario: [ORD-02] Exclude processed, Same Day, and unpaid orders from Instant Order events
- GIVEN an intercepted Shopee Seller Center Orders API payload contains three orders:
  1. Paid order in *Telah diproses* (`processed`) with shipping service `"SPX Instant"`,
  2. Paid order in *Perlu diproses* (`to_process`) with shipping service `"GoSend Same Day"`,
  3. Unpaid order in *Belum Bayar* (`unpaid`) with shipping service `"GrabExpress Instant"`
- WHEN `parseInterceptedPayload` filters the batch
- THEN zero `InstantOrderEvent` items are emitted.

#### Scenario: [ORD-03] Extract Instant Orders via lightweight DOM fallback when API shapes shift
- GIVEN Shopee Seller Center modifies its internal Orders API JSON schema so `parseInterceptedPayload` finds no recognizable order array
- WHEN the `ISOLATED`-world DOM fallback captures the top lightning banner containing `"Pesanan Instant perlu dikirim secepatnya"` alongside visible `No. Pesanan` rows (`"261127D3T4TA0C"`) and shipping label `"Instant 2 Jam"` inside the *Perlu diproses* (`type=toship&source=to_process`) view
- THEN `parseDomFallbackSnapshot` emits a valid `InstantOrderEvent` with `orderSn: "261127D3T4TA0C"`, `shippingService: "Instant 2 Jam"`, and `detectionSource: "dom-fallback"`
- AND records no buyer PII fields.

#### Scenario: [ERR-ORD-01] Gracefully ignore malformed or schema-invalid network payloads
- GIVEN an intercepted response body contains truncated JSON, `null`, or unexpected primitive types in `order_list`
- WHEN `parseInterceptedPayload` executes boundary validation
- THEN it returns an empty event list with a non-fatal parse diagnostic rather than throwing an uncaught exception
- AND previously stored deduplication state and monitoring timers remain unaffected.

#### Scenario: [ERR-ORD-02] Reject non-to-process DOM fallback snapshots and scrub accidental buyer PII text
- GIVEN a DOM fallback snapshot is captured on a *Telah diproses* (`source=processed`) Orders URL or contains a Same Day row alongside a *Perlu diproses* row whose scraped text includes a buyer phone number (`"+628123456789"`) or street address
- WHEN `parseDomFallbackSnapshot` validates the snapshot
- THEN *Telah diproses* snapshots and Same Day rows emit zero `InstantOrderEvent` records
- AND any qualified row scrubs buyer phone/address fields so zero buyer PII is present in the emitted event.

#### Scenario: [EDGE-ORD-01] Recognize all Instant tier courier variants case-insensitively while tolerating missing optional metadata
- GIVEN an intercepted *Perlu diproses* payload contains qualified paid orders using `"Gosend Instant"`, `"SPX Instant"`, `"GrabExpress Instant"`, `"Instant 2 Jam"`, and `"Instant Car"` where `pickupSla` and `itemSummary` are omitted
- WHEN `parseInterceptedPayload` processes the payload
- THEN all five orders emit valid `InstantOrderEvent` records with `pickupSla: undefined` and `itemSummary: undefined`
- AND no order is dropped solely because of courier letter-casing differences or absent optional metadata.

### Requirement: Incoming Chat Detection & Buyer Conversation Filtering
The `src/core/shopee-parser.ts` module MUST detect **Incoming Chat** **Monitored Events** strictly from buyer conversations—identifying new buyer messages (`conversation_id`/`message_id`) or positive unread buyer count increases (`unreadDelta > 0`) via intercepted Webchat network payloads or the unread chat badge DOM fallback—while strictly excluding seller-sent messages as well as platform, promotional, and system notifications.

#### Scenario: [CHAT-01] Emit an Incoming Chat event for a new buyer conversation message
- GIVEN an intercepted Shopee Webchat payload reports a buyer conversation (`conversation_id: "conv-901"`, `message_id: "msg-44"`, `sender_type: "buyer"`, `buyer_name: "budi_shopper"`, `unread_count: 2`)
- WHEN `parseInterceptedPayload` processes the payload
- THEN it emits a typed `IncomingChatEvent` with `conversationId: "conv-901"`, `messageId: "msg-44"`, `buyerName: "budi_shopper"`, and `unreadCount: 2`.

#### Scenario: [CHAT-02] Exclude platform, promotional, and system notifications from Incoming Chat events
- GIVEN an intercepted Seller Center notification or chat payload contains unread items categorized as `"system"`, `"platform_announcement"`, `"promotion"`, or `"shopee_official"`
- WHEN `parseInterceptedPayload` filters the payload
- THEN zero `IncomingChatEvent` records are emitted.

#### Scenario: [CHAT-03] Detect Incoming Chat via unread chat badge DOM fallback
- GIVEN the Webchat API payload shape has changed and is unrecognized
- WHEN the `ISOLATED`-world DOM fallback observes the Seller Center buyer chat badge counter increase from `1` to `3`
- THEN `parseDomFallbackSnapshot` emits an `IncomingChatEvent` reflecting `unreadCount: 3` (`unreadDelta: 2`) and `detectionSource: "dom-fallback"`.

#### Scenario: [ERR-CHAT-01] Reject non-numeric unread counters and missing buyer conversation fields
- GIVEN an intercepted chat payload or DOM fallback snapshot supplies `unread_count: "NaN"` or lacks both a valid buyer `conversation_id` and a positive integer unread counter
- WHEN the parser validates the input at the Zod boundary
- THEN it discards the malformed observation and emits zero `IncomingChatEvent` records without crashing.

#### Scenario: [EDGE-CHAT-01] Ignore seller-sent messages and non-increasing unread counts while tracking downward unread baseline
- GIVEN the previously tracked unread buyer chat count is `3`
- WHEN a Webchat payload arrives with `sender_type: "seller"` or an unread buyer count decrease from `3` to `1` (after the seller reads conversations), followed later by an unread count increase from `1` to `2`
- THEN zero **Incoming Chat** alerts fire for the seller-sent message or the `3 -> 1` drop
- AND the tracked unread baseline updates downward to `1` so the subsequent `1 -> 2` buyer message emits an `IncomingChatEvent` with `unreadDelta: 1`.

### Requirement: Hybrid Content Bridge, Multi-Tab Coordination & Controlled Auto-Refresh with Idle Guard
The `src/content/main-intercept.ts`, `src/content/isolated-bridge.ts`, `src/background/tab-refresh-coordinator.ts`, and `src/background/event-pipeline.ts` modules MUST passively intercept page `fetch`/`XHR` responses in the `MAIN` world without mutating response streams, forward untrusted payloads through protocol-tagged `window.postMessage` envelopes to the `ISOLATED` world for runtime forwarding, mark all open Seller Center **Monitored Tabs** `autoDiscardable: false`, schedule controlled auto-refresh via `chrome.alarms` on already-open Orders tabs only (default 60s, minimum 30s, ±5s random jitter), defer refresh under the **Idle Guard** when the Orders tab is active and the seller interacted within 30s, never silently open tabs when no Orders tab is open, and centrally coordinate multiple open tabs for the same **Seller Region** so duplicate alerts never fire.

#### Scenario: [HYB-01] Forward protocol-tagged MAIN-world network intercepts through the ISOLATED-world boundary
- GIVEN a Seller Center **Monitored Tab** has both `main-intercept.ts` (`MAIN` world) and `isolated-bridge.ts` (`ISOLATED` world) injected
- WHEN the page's own authenticated `fetch` or `XMLHttpRequest` receives a Seller Center Orders or Webchat HTTP 200 response
- THEN `main-intercept.ts` clones the response body without mutating or consuming the page's original response stream and posts a protocol-tagged envelope (`source: "shopee-seller-notifier"`, `protocolVersion: 1`) via `window.postMessage`
- AND `isolated-bridge.ts` validates the envelope origin and protocol tag before forwarding the raw payload to the MV3 Service Worker for Zod parsing.

#### Scenario: [HYB-02] Protect open Seller Center tabs from Memory Saver and schedule jittered Orders refresh
- GIVEN monitoring is enabled with refresh interval `60` seconds and an authenticated Orders **Monitored Tab** is open on `https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process`
- WHEN `tab-refresh-coordinator.ts` registers the **Monitored Tab** and schedules the next refresh cycle
- THEN it sets `autoDiscardable: false` on every open Shopee Seller Center tab
- AND schedules a `chrome.alarms` refresh firing within `[55, 65]` seconds (`60s ± 5s` jitter) targeting only that already-open Orders tab.

#### Scenario: [HYB-03] Defer automatic Orders refresh when Idle Guard detects recent seller interaction
- GIVEN the Orders **Monitored Tab** is currently the active tab in a focused Chrome window and the seller clicked, typed, or scrolled inside it `12` seconds ago (within the 30-second **Idle Guard** window)
- WHEN the scheduled refresh alarm fires
- THEN `tab-refresh-coordinator.ts` defers reloading the Orders tab and reschedules the next check after the remaining **Idle Guard** window
- AND records the deferred check state in **Health Status** without interrupting the seller's fulfillment workflow.

#### Scenario: [EDGE-HYB-01] Surface missing Orders tab warning without silently auto-opening tabs
- GIVEN monitoring is enabled and zero Shopee Seller Center Orders tabs are currently open
- WHEN `tab-refresh-coordinator.ts` evaluates monitoring health or a refresh alarm fires
- THEN it MUST NOT silently call `chrome.tabs.create` to open a Shopee tab
- AND it updates the extension badge and Popup **Health Status** with a warning indicating no Orders **Monitored Tab** is open alongside a quick-open action targeting `https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc`.

#### Scenario: [EDGE-HYB-02] Deduplicate events centrally across multiple open Seller Center tabs for the same store
- GIVEN two open **Monitored Tabs** on `seller.shopee.co.id` both intercept the same newly arrived **Instant Order** `261127D3T4TA0C` within 200ms of each other
- WHEN both `ISOLATED`-world bridges forward their payloads to `event-pipeline.ts`
- THEN `event-pipeline.ts` serializes deduplication per **Seller Region** and persists `261127D3T4TA0C` on the first arrival
- AND suppresses the second tab's duplicate payload so only one alert fires across all **Alert Channels**.

#### Scenario: [ERR-HYB-01] Reject spoofed or cross-origin `window.postMessage` payloads at the ISOLATED bridge
- GIVEN an arbitrary page script or embedded iframe posts a `window.postMessage` object lacking the required protocol tag, using an invalid `protocolVersion`, or originating from a non-matching `event.origin`
- WHEN `isolated-bridge.ts` receives the message event
- THEN it silently discards the message without invoking `chrome.runtime.sendMessage` to the Service Worker.

#### Scenario: [ERR-HYB-02] Handle Orders Monitored Tab closing before a scheduled refresh alarm executes
- GIVEN a refresh alarm was scheduled for Orders **Monitored Tab** `tabId: 42`, and the seller closes that tab before the alarm fires so `chrome.tabs.reload(42)` rejects with a missing-tab error
- WHEN `tab-refresh-coordinator.ts` handles the refresh alarm
- THEN it catches the missing-tab error cleanly without an unhandled rejection, removes `tabId: 42` from the tracked registry, falls back to another open Orders **Monitored Tab** if present (or updates **Health Status** to the missing-tab warning), and MUST NOT call `chrome.tabs.create`.

### Requirement: Baseline Snapshot, Persistent `order_sn` Deduplication & Incoming Chat Alert Cooldown
The `src/core/dedup-engine.ts`, `src/background/event-pipeline.ts`, and `src/adapters/chrome-storage.ts` modules MUST record the first observed batch of **Instant Orders** and unread chat counts upon monitoring start or resume silently as a **Baseline Snapshot**, persist seen `order_sn` identifiers in `chrome.storage.local` with a 7-day rolling TTL and maximum 1,000-entry cap before emitting alerts (guaranteeing idempotency across MV3 Service Worker restarts), and enforce a configurable **Alert Cooldown** (default 30 seconds) on **Incoming Chat** alerts.

#### Scenario: [DEDUP-01] Seed initial Instant Orders and unread counts silently as a Baseline Snapshot
- GIVEN monitoring has just started or resumed from a paused state with no active **Baseline Snapshot** for the current session
- WHEN the first Orders batch containing 4 existing **Instant Orders** and the first Webchat observation showing `unreadCount: 5` arrive
- THEN `dedup-engine.ts` records all 4 `order_sn` entries and `baselineUnreadCount: 5` silently as the **Baseline Snapshot**
- AND returns zero alertable **Monitored Events** so no startup alert flood occurs.

#### Scenario: [DEDUP-02] Guarantee idempotent `order_sn` deduplication across MV3 Service Worker restarts
- GIVEN `order_sn: "261127D3T4TA0C"` was detected after the **Baseline Snapshot**, persisted to `chrome.storage.local`, and alerted
- WHEN the MV3 Service Worker is terminated by Chrome after 30 seconds of inactivity, wakes on the next refresh cycle, and re-observes `"261127D3T4TA0C"` alongside a new order `"261127NEW99999"`
- THEN `event-pipeline.ts` reloads persisted `order_sn` state from `chrome.storage.local` prior to evaluation, suppresses `"261127D3T4TA0C"`, persists `"261127NEW99999"` before dispatching alerts, and emits an alert strictly for `"261127NEW99999"`.

#### Scenario: [DEDUP-03] Collapse rapid Incoming Chat bursts within the Alert Cooldown window
- GIVEN the **Alert Cooldown** is configured to `30` seconds and a buyer **Incoming Chat** alert was emitted at `t = 100s`
- WHEN three additional buyer messages arrive at `t = 104s`, `t = 112s`, and `t = 125s`, followed by another buyer message at `t = 135s`
- THEN the messages at `t = 104s`, `t = 112s`, and `t = 125s` are collapsed without emitting additional alerts (while updating the latest unread baseline)
- AND the message at `t = 135s` (outside the 30-second **Alert Cooldown**) emits a new **Incoming Chat** alert.

#### Scenario: [EDGE-DEDUP-01] Enforce 7-day rolling TTL and 1,000-entry maximum cap on stored `order_sn` records
- GIVEN the persisted `order_sn` store contains 1,000 entries, including 2 entries timestamped 8 days ago and 998 entries within the last 7 days
- WHEN 5 new unique `order_sn` entries are recorded at `nowMs`
- THEN the 2 entries older than 7 days (`604,800,000` ms) are pruned first
- AND the 3 oldest remaining entries are evicted so the persisted store never exceeds 1,000 entries.

#### Scenario: [EDGE-DEDUP-02] Serialize concurrent startup observations to prevent Baseline Snapshot races
- GIVEN monitoring has just started with no **Baseline Snapshot** and two open Orders **Monitored Tabs** on `seller.shopee.co.id` forward overlapping initial batches containing 3 existing **Instant Orders** within 50ms of each other
- WHEN `event-pipeline.ts` processes both concurrent startup messages
- THEN per-**Seller Region** serialization commits the first batch as the silent **Baseline Snapshot** before evaluating the second batch
- AND all 3 pre-existing orders are already persisted as seen so zero false startup alerts fire.

#### Scenario: [ERR-DEDUP-01] Abort alert emission when deduplication persistence to `chrome.storage.local` fails
- GIVEN a new **Instant Order** `"261127FAIL0001"` is eligible to alert, but `chrome.storage.local.set` rejects due to a storage quota or I/O error
- WHEN `event-pipeline.ts` attempts the write-before-emit commit
- THEN it aborts alert dispatch across Desktop, Audio, and Telegram channels for that cycle and records a storage error in the diagnostic log
- AND prevents repeated unpersisted alert storms across Service Worker restarts.

#### Scenario: [ERR-DEDUP-02] Recover safely from corrupted deduplication state in `chrome.storage.local`
- GIVEN `chrome.storage.local` contains a malformed or schema-invalid deduplication object when the MV3 Service Worker wakes up
- WHEN `event-pipeline.ts` loads persisted deduplication state through Zod validation
- THEN it discards the corrupted record, resets to an unseeded state so the next observed batch is absorbed silently as a fresh **Baseline Snapshot** (preventing an alert storm), and appends a storage-recovery entry to the diagnostic log.

### Requirement: Active-Tab Trigger Policy, Alert Channel Routing & Alert Batch Coalescing
The `src/core/alert-policy.ts` module MUST ensure every new **Instant Order** ALWAYS triggers all enabled **Alert Channels** (Desktop Notification, Audio Alert, Telegram DM) regardless of Chrome window focus or tab visibility; suppress **Incoming Chat** alerts across Desktop, Audio, and Telegram by default whenever the Chrome window is focused AND a Webchat **Monitored Tab** is active; allow bypassing that chat suppression via the configurable *"Always notify chat when tab is active"* override toggle; and coalesce multiple new **Instant Orders** detected in the same update cycle into a single **Alert Batch** Telegram DM.

#### Scenario: [POL-01] Always trigger all enabled Alert Channels for an Instant Order regardless of focus
- GIVEN Desktop Notification, Audio Alert, and Telegram DM are enabled, the Chrome window is focused, and the seller is actively viewing the Orders **Monitored Tab**
- WHEN a new **Instant Order** `"261127D3T4TA0C"` passes deduplication
- THEN `decideAlertDispatch` schedules delivery to all three enabled **Alert Channels** (Desktop Notification, Audio Alert, and Telegram DM) with zero suppression.

#### Scenario: [POL-02] Suppress Incoming Chat across all Alert Channels while Webchat tab is active and focused
- GIVEN *"Always notify chat when tab is active"* is disabled (`false`), the Chrome window is focused, and a Shopee Webchat **Monitored Tab** is the active tab
- WHEN a new **Incoming Chat** passes **Alert Cooldown**
- THEN `decideAlertDispatch` suppresses Desktop Notification, Audio Alert, and Telegram DM for that event.

#### Scenario: [POL-03] Override active-tab chat suppression when configured by the seller
- GIVEN *"Always notify chat when tab is active"* is enabled (`true`), the Chrome window is focused, and a Shopee Webchat **Monitored Tab** is active
- WHEN a new **Incoming Chat** passes **Alert Cooldown**
- THEN `decideAlertDispatch` routes the alert to all enabled **Alert Channels** (Desktop Notification, Audio Alert, and Telegram DM).

#### Scenario: [POL-04] Coalesce multiple Instant Orders in one cycle into a single Alert Batch Telegram DM
- GIVEN three new unique **Instant Orders** (`"261127A00001"`, `"261127A00002"`, `"261127A00003"`) are detected in the same update cycle
- WHEN `decideAlertDispatch` and `formatTelegramMessage` prepare Telegram delivery
- THEN they coalesce all three orders into exactly one **Alert Batch** Telegram DM listing all three `order_sn` values, their shipping services, and the Orders deep link
- AND prevent sending three separate rapid-fire Telegram requests.

#### Scenario: [EDGE-POL-01] Honor Master On/Off switch and per-event quick toggles before routing
- GIVEN Master monitoring is enabled, **Instant Order** monitoring is enabled, and **Incoming Chat** monitoring is toggled off (or Master monitoring is toggled off)
- WHEN both an **Instant Order** and an **Incoming Chat** observation arrive
- THEN disabled event types emit zero alerts across all **Alert Channels** while enabled event types continue routing normally (and zero events route when Master monitoring is off).

#### Scenario: [EDGE-POL-02] Deliver Incoming Chat alerts when Webchat tab is active inside an unfocused Chrome window
- GIVEN *"Always notify chat when tab is active"* is disabled (`false`) and a Shopee Webchat **Monitored Tab** is the active tab inside a Chrome window, while the Chrome window is NOT focused because the seller is working in another desktop application
- WHEN a new **Incoming Chat** passes **Alert Cooldown**
- THEN `decideAlertDispatch` MUST NOT suppress the alert and routes it to all enabled **Alert Channels** (Desktop Notification, Audio Alert, and Telegram DM).

#### Scenario: [ERR-POL-01] Skip Telegram dispatch cleanly when enabled without valid credentials while preserving other channels
- GIVEN Desktop Notification, Audio Alert, and Telegram DM are all enabled, but Bot Token or Chat ID is empty or invalid
- WHEN a new **Instant Order** passes deduplication
- THEN `decideAlertDispatch` schedules Desktop Notification and Audio Alert normally, skips the Telegram API call, and emits a configuration-missing diagnostic warning without throwing.

### Requirement: Session Expired Alert & Automatic Authentication Recovery
The `src/core/shopee-parser.ts`, `src/background/event-pipeline.ts`, and `src/background/tab-refresh-coordinator.ts` modules MUST detect unauthenticated Seller Center states—including redirects to `/account/signin` or HTTP `401`/`403` responses—persist session state in `chrome.storage.local`, emit a one-time **Session Expired Alert** to Desktop Notification and Telegram DM (if enabled), set the extension badge to `!`, pause automatic Orders tab refreshes, and automatically reset session health and resume refreshes upon observing an authenticated Seller Center response.

#### Scenario: [SESS-01] Emit one-time Session Expired Alert, set `!` badge, and pause auto-refresh on auth loss
- GIVEN monitoring is active and the seller's Shopee session is currently marked authenticated
- WHEN a **Monitored Tab** redirects to `/account/signin` or intercepts an HTTP `401` or `403` Seller Center API response
- THEN `event-pipeline.ts` persists session state as `expired` in `chrome.storage.local`, emits exactly one **Session Expired Alert** via Desktop Notification and (if enabled) Telegram DM, sets the extension badge text to `!`, and instructs `tab-refresh-coordinator.ts` to pause scheduled Orders tab auto-refresh alarms
- AND updates Popup **Health Status** to reflect that re-login is required.

#### Scenario: [SESS-02] Automatically recover session state and resume auto-refresh after re-login
- GIVEN the session state is currently `expired`, the badge displays `!`, and auto-refresh is paused
- WHEN the seller signs back into Shopee Seller Center and any **Monitored Tab** emits a valid authenticated HTTP `200` Seller Center response
- THEN `event-pipeline.ts` persists session state as `authenticated`, clears the `!` badge, resumes scheduled Orders tab auto-refresh alarms, and records a session-recovery event in the diagnostic log.

#### Scenario: [EDGE-SESS-01] Suppress duplicate Session Expired Alerts across repeated signals and Service Worker restarts
- GIVEN the session state is already persisted as `expired` in `chrome.storage.local` and the one-time **Session Expired Alert** has been sent
- WHEN the MV3 Service Worker restarts or additional HTTP `401`/`403` responses or `/account/signin` navigations occur before the seller logs back in
- THEN `event-pipeline.ts` reloads the persisted `expired` state, emits zero additional Desktop or Telegram **Session Expired Alerts**, and keeps auto-refresh paused until authentication recovers.

#### Scenario: [ERR-SESS-01] Preserve badge, refresh pause, and Desktop alert if Telegram fails during Session Expired Alert
- GIVEN Telegram DM is enabled, but `api.telegram.org` is unreachable when the seller's Shopee session expires
- WHEN `event-pipeline.ts` handles the unauthenticated Seller Center transition
- THEN the `!` badge, Orders auto-refresh pause, Popup **Health Status** warning, and Desktop Notification **Session Expired Alert** still execute immediately while Telegram failure is logged independently.

### Requirement: Desktop Notifications, Click Focus Routing & Offscreen Audio Playback
The `src/adapters/chrome-notifications.ts`, `src/background/notification-router.ts`, `src/adapters/chrome-offscreen.ts`, `src/offscreen/offscreen.html`, and `src/offscreen/audio-player.ts` modules MUST deliver interactive, PII-free Desktop Notifications that focus the Chrome window, activate the matching **Monitored Tab** (or open the default **Seller Region** URL if closed), and dismiss the notification upon click; and MUST play two distinct built-in audio assets (urgent chime for **Instant Order**, soft ding for **Incoming Chat**) via a `chrome.offscreen` (`AUDIO_PLAYBACK`) document honoring per-event volume (`0–100%`) and repeat count (default `2` for **Instant Order**, `1` for **Incoming Chat**).

#### Scenario: [NOTIF-01] Focus Chrome window, activate matching Monitored Tab, and dismiss Desktop Notification on click
- GIVEN an **Instant Order** Desktop Notification is displayed and an Orders **Monitored Tab** exists in a background Chrome window
- WHEN the seller clicks the Desktop Notification
- THEN `notification-router.ts` focuses that Chrome window, activates the Orders **Monitored Tab** (or the Webchat **Monitored Tab** for an **Incoming Chat** notification), and calls `chrome.notifications.clear` to dismiss the notification.

#### Scenario: [NOTIF-02] Open default Seller Center URL when clicking a Desktop Notification whose Monitored Tab was closed
- GIVEN an **Instant Order** or **Incoming Chat** Desktop Notification was emitted and the seller subsequently closed all matching **Monitored Tabs**
- WHEN the seller clicks the Desktop Notification
- THEN `notification-router.ts` opens the active **Seller Region** Orders URL (`https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc`) for an **Instant Order** or Webchat URL for an **Incoming Chat** in a focused Chrome window and dismisses the notification.

#### Scenario: [ERR-NOTIF-01] Fall back to opening default Seller Region URL if the target Monitored Tab closes mid-click
- GIVEN `notification-router.ts` locates a matching Orders **Monitored Tab**, but the tab closes before `chrome.tabs.update` executes and the focus call rejects
- WHEN the click handler catches the missing-tab rejection
- THEN it opens the default **Seller Region** Orders URL in a focused window and still calls `chrome.notifications.clear` without leaving an unhandled error.

#### Scenario: [AUD-01] Play distinct built-in audio via offscreen document with configured volume and repeat count
- GIVEN Audio Alert is enabled with **Instant Order** volume `90`% / repeat `2` and **Incoming Chat** volume `60`% / repeat `1`
- WHEN an **Instant Order** alert dispatches
- THEN `chrome-offscreen.ts` ensures a single `chrome.offscreen` document (`offscreen.html`) with reason `AUDIO_PLAYBACK` exists and sends a typed playback command selecting the urgent chime asset (`instant-order`) at volume `0.9` with `repeatCount: 2`
- AND an **Incoming Chat** alert selects the soft ding asset (`incoming-chat`) at volume `0.6` with `repeatCount: 1`.

#### Scenario: [ERR-AUD-01] Isolate offscreen audio failures so Desktop and Telegram Alert Channels still succeed
- GIVEN `chrome.offscreen.createDocument` or audio playback rejects due to an OS audio device error or unsupported audio context state
- WHEN an **Instant Order** alert dispatches across all enabled **Alert Channels**
- THEN the audio adapter catches and logs the playback error to the diagnostic log without aborting Desktop Notification or Telegram DM delivery.

#### Scenario: [EDGE-AUD-01] Serialize concurrent offscreen document creation and skip silent volume cleanly
- GIVEN no offscreen document exists yet and an **Instant Order** and an **Incoming Chat** alert trigger concurrently (or an alert is configured with volume `0`%)
- WHEN `chrome-offscreen.ts` processes the playback requests
- THEN concurrent callers share a single in-flight `createDocument` guard so Chrome never rejects with a duplicate offscreen document error
- AND a `0`% volume alert skips audio playback cleanly without creating an unnecessary audio error.

### Requirement: Direct Telegram Bot DM Delivery, Bounded Retry & Fail-Fast Diagnostics
The `src/core/telegram-client.ts`, `src/core/alert-policy.ts`, and `src/background/telegram-dispatcher.ts` modules MUST send Telegram DMs directly from the MV3 Service Worker to `https://api.telegram.org/bot<TOKEN>/sendMessage` using actionable, PII-free templates (`🚨 PESANAN INSTANT BARU` for **Instant Order** with `order_sn`, courier, pickup SLA if available, item summary if available, timestamp, and deep link `/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc`; `💬 CHAT PEMBELI BARU` for **Incoming Chat** with unread delta / buyer name if available, timestamp, and Webchat deep link), execute bounded retry up to 3 total attempts via `chrome.alarms` exponential backoff on network/offline errors, HTTP `5xx`, or HTTP `429` (honoring `retry_after`), and fail fast immediately on HTTP `400`/`401`/`403` with actionable, secret-redacted diagnostics.

#### Scenario: [TG-01] Deliver actionable Instant Order and Incoming Chat Telegram DMs directly with zero buyer PII
- GIVEN Telegram DM is enabled with valid Bot Token and Chat ID stored in `chrome.storage.local`
- WHEN an **Instant Order** (`261127D3T4TA0C`, `GoSend Instant`, `Atur pickup dalam 58m 36d`, `Kopi Arabika 250g (x2)`) is dispatched
- THEN `telegram-dispatcher.ts` calls `fetch("https://api.telegram.org/bot<TOKEN>/sendMessage", { method: "POST", ... })` with message body containing `🚨 PESANAN INSTANT BARU`, `261127D3T4TA0C`, `GoSend Instant`, `Atur pickup dalam 58m 36d`, `Kopi Arabika 250g (x2)`, formatted timestamp, and deep link `https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc` and containing zero buyer phone numbers or street addresses
- AND when an **Incoming Chat** is dispatched, the message body contains `💬 CHAT PEMBELI BARU`, unread delta / buyer name (if available), timestamp, and the Webchat deep link
- AND HTTP `200` updates **Health Status** last Telegram delivery status to healthy.

#### Scenario: [TG-02] Retry transient Telegram network and HTTP 5xx failures up to 3 attempts via `chrome.alarms`
- GIVEN a Telegram `sendMessage` request fails with a network TypeError (offline) on attempt 1 and HTTP `503` on attempt 2
- WHEN `telegram-client.ts` classifies each failure
- THEN `telegram-dispatcher.ts` persists the pending delivery job in `chrome.storage.local` and schedules exponential backoff retries via `chrome.alarms` for attempts 2 and 3
- AND if attempt 3 also fails, retries stop permanently at 3 attempts and record a redacted delivery-exhausted error in **Health Status** and the diagnostic log.

#### Scenario: [EDGE-TG-01] Honor Telegram HTTP 429 `retry_after` duration during bounded retry
- GIVEN Telegram responds with HTTP `429` and JSON payload `{ "ok": false, "error_code": 429, "parameters": { "retry_after": 18 } }` on attempt 1
- WHEN `telegram-client.ts` computes the retry delay
- THEN it schedules the attempt 2 `chrome.alarms` wakeup for at least `18` seconds (`retry_after`) rather than a shorter backoff interval
- AND respects the maximum 3-attempt cap.

#### Scenario: [ERR-TG-01] Fail fast without retrying on permanent HTTP 400, 401, or 403 errors and redact Bot Token
- GIVEN Telegram responds with HTTP `401` (`Unauthorized`), HTTP `400` (`Bad Request: chat not found`), or HTTP `403` (`Forbidden: bot was blocked by the user`)
- WHEN `telegram-client.ts` classifies the response
- THEN zero retry alarms are scheduled (immediate fail-fast)
- AND **Health Status** and the diagnostic log record an actionable guidance message (e.g., verify Bot Token, verify Chat ID, or send `/start` to the bot) with any occurrence of the Bot Token redacted as `[REDACTED]`.

#### Scenario: [ERR-TG-02] Fall back to bounded exponential backoff on non-JSON 5xx or HTTP 429 missing `retry_after`
- GIVEN a gateway proxy returns an HTML HTTP `502` body or HTTP `429` JSON omitting `parameters.retry_after`
- WHEN `telegram-client.ts` parses and classifies the error response
- THEN it avoids JSON parse crashes, schedules bounded exponential backoff via `chrome.alarms` up to the 3-attempt limit, and ensures any URL/error diagnostic redacts the Bot Token as `[REDACTED]`.

### Requirement: Frameworkless Popup Dashboard & Options Management UI
The `src/ui/popup/*` and `src/ui/options/*` modules MUST be implemented in frameworkless HTML, modern CSS, and strict TypeScript, providing a Popup with Master On/Off toggle, per-event quick toggles (**Instant Order**, **Incoming Chat**), real-time **Health Status** (Orders/Webchat **Monitored Tab** status, login session state, last check timestamp, last Telegram status), quick *"Buka Daftar Pesanan"* button, separate test buttons (*Test Desktop & Audio* and *Test Telegram*), and an Options link; and an Options page with masked Bot Token (plus reveal toggle) & Chat ID + Test Telegram, refresh interval & **Idle Guard** settings, chat **Alert Cooldown**, active-tab chat override toggle, per-event audio volume & repeat count + audio preview, opt-in **Seller Region** permissions, and a bounded 20-entry diagnostic event/error log.

#### Scenario: [UI-01] Display real-time Health Status, toggles, quick-open Orders button, and separate test actions in Popup
- GIVEN the seller opens the extension Popup while an Orders **Monitored Tab** is open, session state is `authenticated`, and the last Telegram send succeeded
- WHEN `popup.ts` loads state from `chrome.storage.local` and requests current **Health Status** from the Service Worker
- THEN the Popup renders the Master On/Off toggle, **Instant Order** and **Incoming Chat** quick toggles, real-time **Health Status** (Orders tab open, Webchat tab status, login session state, last check timestamp, last Telegram status), the *"Buka Daftar Pesanan"* button targeting `/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc`, separate *Test Desktop & Audio* and *Test Telegram* buttons, and an Options link
- AND clicking *Test Desktop & Audio* triggers only Desktop Notification + Offscreen Audio without sending a Telegram DM, whereas clicking *Test Telegram* sends a test DM via the Service Worker and displays the pass/fail result inline.

#### Scenario: [UI-02] Manage credentials, timing, audio previews, and opt-in Seller Regions in the Options page
- GIVEN the seller opens the Options page
- WHEN the seller enters a Telegram Bot Token (masked by default with a show/hide reveal toggle) and Chat ID, adjusts Orders refresh interval (`30–600s`), **Idle Guard** window (`0–300s`), chat **Alert Cooldown** (`0–300s`), *"Always notify chat when tab is active"*, per-event audio volume (`0–100%`) and repeat count (`1–5`), clicks audio preview, and saves
- THEN `options.ts` validates all inputs against the `src/core/config.ts` Zod schema, persists them to `chrome.storage.local`, triggers the offscreen audio preview on click, and reflects live opt-in **Seller Region** permission toggles.

#### Scenario: [UI-03] Render a bounded 20-entry FIFO diagnostic event and error log with redacted secrets
- GIVEN 25 diagnostic events and errors (including a Telegram `401` failure URL containing the Bot Token) have been recorded over time
- WHEN the seller views the diagnostic log section on the Options page
- THEN only the 20 most recent entries are retained and rendered in reverse chronological order
- AND no raw Bot Token or buyer PII appears in any rendered log entry.

#### Scenario: [ERR-UI-01] Block invalid settings and surface inline errors on failed Test Telegram
- GIVEN the seller enters a refresh interval of `10` seconds (below the 30-second minimum) or clicks *Test Telegram* while Bot Token or Chat ID is empty
- WHEN the seller submits the form or clicks *Test Telegram*
- THEN `options.ts` prevents persisting invalid values, highlights inline validation guidance, and avoids sending an unconfigured request to `api.telegram.org`.

#### Scenario: [EDGE-UI-01] Revert denied Seller Region toggle in Options and show degraded Health Status in Popup on Service Worker failure
- GIVEN the seller toggles an opt-in **Seller Region** checkbox in Options and cancels Chrome's permission prompt, OR the Popup's runtime status query fails while waking the Service Worker
- WHEN the respective UI controller handles the result
- THEN `options.ts` immediately reverts the checkbox to unchecked and displays inline permission-denied guidance without persisting the region
- AND `popup.ts` renders a non-crashing degraded **Health Status** indicator while preserving quick toggles and the *"Buka Daftar Pesanan"* button.
