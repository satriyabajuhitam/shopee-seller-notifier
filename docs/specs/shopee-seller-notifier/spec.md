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

## Requirements
### Requirement: Configuration Schema, Local Credential Isolation & Seller Region Permissions
The `src/core/config.ts`, `src/core/contracts.ts`, `manifest.json`, and `src/adapters/chrome-permissions.ts` modules SHALL validate all stored configuration through strict Zod schemas including **WhatsApp Group** fields (`whatsappEnabled`, `whatsappGatewayUrl`, `whatsappUsername`, `whatsappPassword`, `whatsappTargetPhone`), enforce safe numeric bounds (`refreshIntervalSeconds` in `30–600`, `idleGuardSeconds` in `0–300`, audio volumes `instantOrderVolume` and `sameDayOrderVolume` in `0–100`, audio repeat counts `instantOrderRepeats` and `sameDayOrderRepeats` in `1–5`), enforce valid **Monitoring Schedule** fields, validate and normalize **WhatsApp Gateway** URLs (supporting base URLs, subpaths, trailing slashes, and `/send/message` endpoint URLs, requiring `https://` for remote hosts while strictly allowing `http:` only when `parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1"`, and rejecting malformed URLs, non-HTTPS remote or lookalike URLs such as `http://localhost.evil.com`, and embedded URL credentials), enforce paired Basic Auth validation (both empty or both non-empty; rejecting half-filled username/password pairs), validate `whatsappTargetPhone` against Group JID (`^\d+(?:-\d+)?@g\.us$`), personal JID (`^\d+@s\.whatsapp\.net$`), or numeric phone (`^\+?\d{8,15}$`) with zero whitespace, load existing `chrome.storage.local` payloads lacking WhatsApp fields cleanly with `recoveredFields: []` and defaults (`whatsappEnabled: false`, empty gateway fields) without wiping valid Telegram credentials or schedule settings, store Telegram and **WhatsApp Gateway** credentials exclusively in `chrome.storage.local` (never `chrome.storage.sync`), keep install-time `host_permissions` minimal (`https://seller.shopee.co.id/*` and `https://api.telegram.org/*`), and declare `optional_host_permissions` for additional regional **Seller Regions** plus user-supplied **WhatsApp Gateway** origins (`https://*/*`, `http://localhost/*`, `http://127.0.0.1/*`) requested dynamically on explicit user action using port-stripped Chrome MV3 match patterns (`${protocol}//${hostname}/*`).

#### Scenario: [CONF-01] Load validated defaults on fresh extension initialization
- GIVEN `chrome.storage.local` contains no previously saved configuration
- WHEN the configuration loader resolves active settings through `src/core/config.ts`
- THEN it returns a schema-validated default configuration with monitoring enabled (`monitoringEnabled: true`), `instantOrderEnabled: true`, `sameDayEnabled: true`, Indonesia (`seller.shopee.co.id`) active, Orders refresh interval set to `60` seconds (minimum `30` seconds), **Idle Guard** window set to `30` seconds, **Instant Order** schedule disabled (`instantScheduleEnabled: false`, 24/7 active, fallback window `[0,1,2,3,4,5,6]` `08:00–17:00`), **Same Day Order** schedule disabled (`sameDayScheduleEnabled: false`, 24/7 active, fallback **Same Day Window** `[0,1,2,3,4,5,6]` `13:30–14:00`), and audio repeats set to `2` for **Instant Order** and `1` for **Same Day Order**
- AND all **Alert Channels** default to Desktop Notification enabled, Audio Alert enabled (volume `80`% for both **Instant Order** and **Same Day Order**), Telegram DM disabled until Bot Token and Chat ID are configured, and **WhatsApp Group** disabled (`whatsappEnabled: false`, empty gateway fields) until configured.

#### Scenario: [CONF-02] Grant opt-in host permission for an additional Seller Region
- GIVEN the seller operates an additional store on `seller.shopee.com.my`
- WHEN the seller enables Malaysia (`https://seller.shopee.com.my/*`) in the Options page
- THEN the permissions adapter requests `optional_host_permissions` for `https://seller.shopee.com.my/*`
- AND upon user grant, `seller.shopee.com.my` is persisted in the enabled **Seller Regions** list, dynamic `MAIN`/`ISOLATED` content scripts are registered for that origin, and it is monitored using the same detection pipeline as `seller.shopee.co.id`.

#### Scenario: [ERR-CONF-01] Reject out-of-range settings and corrupted storage schemas
- GIVEN `chrome.storage.local` contains a tampered or corrupted configuration object with `refreshIntervalSeconds: 5`, `instantOrderVolume: 150`, and `sameDayOrderRepeats: 9`
- WHEN the configuration loader parses the stored object via Zod
- THEN invalid fields are rejected rather than passed downstream to `chrome.alarms` or audio playback
- AND safe schema-validated fallback defaults (`refreshIntervalSeconds: 60`, `instantOrderVolume: 80`, `sameDayOrderRepeats: 1`) are applied while recording a schema-recovery diagnostic entry.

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

#### Scenario: [EDGE-CONF-03] Migrate legacy storage payloads containing obsolete chat keys without corruption recovery or data loss
- GIVEN `chrome.storage.local` contains a pre-upgrade `extensionConfig` object with valid `telegramBotToken`, `telegramChatId`, `refreshIntervalSeconds: 45`, and legacy chat keys (`incomingChatEnabled: true`, `chatCooldownSeconds: 30`, `notifyChatWhenTabActive: true`, `incomingChatVolume: 70`, `incomingChatRepeats: 1`), plus a legacy `healthStatus` containing `webchatTabOpen: true`
- WHEN `parseConfigWithRecovery` and `HealthStatusSchema` load those objects
- THEN both parse cleanly with `recoveredFields: []` and zero diagnostic recovery warnings, stripping obsolete chat keys while preserving `telegramBotToken`, `telegramChatId`, and `refreshIntervalSeconds: 45`
- AND missing new schedule or Same Day fields receive schema defaults (`sameDayEnabled: true`, `sameDayScheduleEnabled: false`, `sameDayStartTime: "13:30"`, `sameDayEndTime: "14:00"`, `instantScheduleEnabled: false`).

#### Scenario: [CONF-03] Load default WhatsApp configuration disabled and normalize valid remote HTTPS and local development gateway URLs
- GIVEN `chrome.storage.local` contains no previously saved configuration, and a subsequent configuration update enables **WhatsApp Group** with `whatsappGatewayUrl: "https://gateway.example.com/api/send/message/"`, `whatsappUsername: "admin"`, `whatsappPassword: "secret-pass-123"`, and `whatsappTargetPhone: "120363000000000000@g.us"` (or local dev `"http://localhost:3000///"` / `"http://127.0.0.1:8080"` with empty auth and legacy group JID `"628123456789-1600000000@g.us"`, personal JID `"628123456789@s.whatsapp.net"`, or numeric phone `"628123456789"`)
- WHEN `src/core/config.ts` loads defaults and validates the update via `validateConfigUpdate`
- THEN initial defaults return `whatsappEnabled: false`, `whatsappGatewayUrl: ""`, `whatsappUsername: ""`, `whatsappPassword: ""`, `whatsappTargetPhone: ""`, and `healthStatus.whatsapp.status: "unconfigured"`
- AND valid remote `https://` and local `http://localhost` / `http://127.0.0.1` updates succeed, normalizing trailing slashes and trailing `/send/message` segments cleanly via `normalizeWhatsAppGatewayUrl` (producing `"https://gateway.example.com/api"` and `"http://localhost:3000"`), while accepting Group JID, personal JID, and numeric phone targets.

#### Scenario: [CONF-04] Request dynamic optional host permission strictly for the configured port-stripped WhatsApp Gateway origin
- GIVEN `manifest.json` keeps static `host_permissions` limited to `https://seller.shopee.co.id/*` and `https://api.telegram.org/*` and declares `optional_host_permissions` including `https://*/*`, `http://localhost/*`, and `http://127.0.0.1/*`
- WHEN `src/adapters/chrome-permissions.ts` (`extractWhatsAppGatewayOriginPattern` and `requestWhatsAppGatewayOrigin`) requests host permission for `"https://gateway.example.com:8443/api/send/message"` or `"http://localhost:3000/send/message"` on explicit user action
- THEN it calls `chrome.permissions.request` strictly for the port-stripped Chrome MV3 match pattern (`"https://gateway.example.com/*"` or `"http://localhost/*"`) rather than broad wildcard `"https://*/*"` or an invalid port-bearing match pattern
- AND reports `{ granted: true, originPattern }` upon approval without registering Shopee content scripts on the gateway origin.

#### Scenario: [ERR-CONF-03] Reject non-HTTPS remote or lookalike WhatsApp Gateway URLs, embedded URL credentials, half-filled Basic Auth, and invalid target phone formats
- GIVEN an incoming configuration update supplies any of: non-HTTPS remote URL `"http://gateway.example.com"`, hostname-spoofed HTTP URL `"http://localhost.evil.com"`, URL with embedded credentials `"https://admin:secret-pass-123@gateway.example.com"`, malformed URL `"not a url"`, half-filled Basic Auth (`whatsappUsername: "admin"` with `whatsappPassword: ""` or vice versa), invalid `whatsappTargetPhone` (`"120363 0000@g.us"`, `"abc@invalid"`, or `"123"`), or `whatsappEnabled: true` with empty `whatsappGatewayUrl` or `whatsappTargetPhone`
- WHEN `validateConfigUpdate` and `updateValidatedConfig` evaluate the payload
- THEN validation fails with explicit per-field errors without persisting invalid values
- AND neither `whatsappPassword` nor any embedded URL credential is echoed into diagnostic logs.

#### Scenario: [EDGE-CONF-04] Keep WhatsApp Gateway credentials isolated to `chrome.storage.local` and migrate pre-WhatsApp configs cleanly
- GIVEN `chrome.storage.local` contains an existing pre-WhatsApp `extensionConfig` with valid `telegramBotToken`, `telegramChatId`, `refreshIntervalSeconds: 45`, and custom **Monitoring Schedule** settings (with zero WhatsApp keys), plus an existing `healthStatus` lacking a `whatsapp` field
- WHEN `parseConfigWithRecovery` and `HealthStatusSchema` load those records and the seller subsequently saves WhatsApp credentials
- THEN pre-WhatsApp storage parses cleanly with `recoveredFields: []` and zero recovery warnings, preserving all Telegram and schedule fields while defaulting `whatsappEnabled: false`, empty WhatsApp strings, and `healthStatus.whatsapp.status: "unconfigured"`
- AND saving WhatsApp credentials writes exclusively to `chrome.storage.local` with zero calls to `chrome.storage.sync`.

#### Scenario: [EDGE-CONF-05] Recover corrupted WhatsApp storage fields independently without wiping valid Telegram credentials or leaking secrets
- GIVEN `chrome.storage.local` contains valid `telegramBotToken` and `telegramChatId` alongside corrupted `whatsappEnabled: true`, `whatsappGatewayUrl: "https://admin:secret-pass-123@gateway.example.com"` (or `"http://remote-insecure.example.com"`), and half-filled `whatsappUsername: "admin"` / `whatsappPassword: ""`
- WHEN `parseConfigWithRecovery` parses the stored configuration
- THEN it resets only the invalid WhatsApp fields to safe defaults (`whatsappEnabled: false`, empty gateway fields) with a secret-redacted config-recovery diagnostic entry containing zero raw passwords or embedded URL credentials
- AND preserves the valid `telegramBotToken` and `telegramChatId` intact.

### Requirement: Instant Order Detection, Tier Filtering & PII-Free Extraction
The `src/core/shopee-parser.ts` module MUST parse untrusted intercepted Shopee Seller Center network responses (and lightweight DOM fallback snapshots when API response shapes shift) to emit typed **Instant Order** **Monitored Events** strictly for confirmed paid orders in *Perlu Dikirim -> Perlu diproses* (`type=toship&source=to_process`) awaiting pickup arrangement whose shipping service belongs to the Instant delivery tier (`GoSend Instant`, `GrabExpress Instant`, `SPX Instant`, `Instant 2 Jam`, `Instant Car` — matched case-insensitively), strictly excluding *Telah diproses* (`processed`), *Same Day*, and *Belum Bayar* (`unpaid`) orders, and NEVER extracting or emitting buyer PII (phone numbers or street addresses).

#### Scenario: [ORD-01] Parse a qualified Instant Order from an intercepted network response without buyer PII
- GIVEN an intercepted Shopee Seller Center Orders API JSON payload for `type=toship&source=to_process` contains a paid order `order_sn: "261127D3T4TA0C"` awaiting pickup arrangement with shipping service `"GoSend Instant"`, pickup SLA text `"Atur pickup dalam 58m 36d"`, item summary `"Kopi Arabika 250g (x2)"`, and raw buyer fields `buyer_phone: "+628123456789"` and `shipping_address: "Jl. Sudirman No. 10"`
- WHEN `parseInterceptedPayload` validates and parses the payload
- THEN it emits a typed `InstantOrderEvent` containing `orderSn: "261127D3T4TA0C"`, `shippingService: "GoSend Instant"`, `pickupSla: "Atur pickup dalam 58m 36d"`, and `itemSummary: "Kopi Arabika 250g (x2)"`
- AND the emitted event object contains neither `buyer_phone` nor `shipping_address` nor any buyer phone/address string anywhere in its fields.

#### Scenario: [ORD-02] Exclude processed, Same Day, and unpaid orders from Instant Order events
- GIVEN an intercepted Shopee Seller Center Orders API payload contains three orders:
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

### Requirement: Hybrid Content Bridge, Multi-Tab Coordination & Controlled Auto-Refresh with Idle Guard
The `src/content/main-intercept.ts`, `src/content/isolated-bridge.ts`, `src/background/tab-refresh-coordinator.ts`, and `src/background/event-pipeline.ts` modules SHALL passively intercept Orders/Seller Center `XMLHttpRequest` (`XHR`) responses in the `MAIN` world without wrapping `window.fetch` (preventing Chromium from attributing adblocked or reload-aborted page `fetch()` rejections to `content/main-intercept.js`) and without pulling runtime Zod into `content/main-intercept.js`, forward untrusted payloads through protocol-tagged `window.postMessage` envelopes to the `ISOLATED` world without any Webchat/chat badge scraping, mark all open Seller Center **Monitored Tabs** `autoDiscardable: false`, schedule controlled `chrome.alarms` auto-refresh on already-open Orders tabs whenever `monitoringEnabled: true`, session is not `expired`, an Orders tab is open, AND at least one order tier (**Instant Order** or **Same Day Order**) is enabled and inside its active **Monitoring Schedule**, pause auto-refresh when both tiers are disabled or outside their active schedules, schedule boundary wakeup alarms around upcoming active schedule windows so scheduled windows start promptly (subject to **Idle Guard**), defer refresh under the **Idle Guard** when the Orders tab is active and the seller interacted within `idleGuardSeconds`, never silently open tabs when no Orders tab is open, and centrally coordinate multiple open tabs for the same **Seller Region** so duplicate alerts never fire.

#### Scenario: [HYB-01] Forward protocol-tagged MAIN-world XHR intercepts without wrapping window.fetch through the ISOLATED-world boundary
- GIVEN a Seller Center Orders **Monitored Tab** has both `main-intercept.ts` (`MAIN` world) and `isolated-bridge.ts` (`ISOLATED` world) injected
- WHEN the page's own authenticated `XMLHttpRequest` (`XHR`) receives a Seller Center Orders HTTP 200 response (while `window.fetch` remains native/unwrapped so page `fetch()` rejections never attribute to `content/main-intercept.js`)
- THEN `main-intercept.ts` parses the XHR response safely without mutating page XHR state and posts a protocol-tagged envelope (`source: "shopee-seller-notifier"`, `protocolVersion: 1`) via `window.postMessage`
- AND `isolated-bridge.ts` validates the envelope origin and protocol tag before forwarding the raw payload to the MV3 Service Worker for Zod parsing without collecting any chat badge selectors.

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

#### Scenario: [HYB-04] Run auto-refresh when at least one tier is enabled and active, and pause only when both tiers are inactive
- GIVEN `monitoringEnabled: true`, session is `authenticated`, an Orders **Monitored Tab** is open, `instantOrderEnabled: true` with `instantScheduleEnabled: true` (`08:00–17:00`), and `sameDayEnabled: true` with `sameDayScheduleEnabled: true` (`13:30–14:00`)
- WHEN `tab-refresh-coordinator.ts` evaluates scheduling at `10:00` (Instant active, Same Day inactive), at `17:30` (both tiers outside schedule), when `instantOrderEnabled: false` during `13:35` (Same Day active only), and when both `instantOrderEnabled: false` and `sameDayEnabled: false`
- THEN at `10:00` and `13:35` jittered Orders auto-refresh alarms are active
- AND at `17:30` active Orders refresh alarms are cleared while a schedule-boundary wakeup alarm is scheduled for `08:00`, whereas when both tiers are disabled refresh alarms are cleared with zero wakeup alarms scheduled.

#### Scenario: [HYB-05] Wake promptly via schedule-boundary alarm when an active window opens
- GIVEN `monitoringEnabled: true`, session is `authenticated`, an Orders **Monitored Tab** (`tabId: 12`) is open, `instantOrderEnabled: false`, and `sameDayEnabled: true` with `sameDayScheduleEnabled: true` (`13:30–14:00`), so auto-refresh was paused at `13:00` with a boundary alarm set for `13:30`
- WHEN the `13:30` schedule-boundary alarm fires and `tabId: 12` is not blocked by **Idle Guard**
- THEN `tab-refresh-coordinator.ts` reloads `tabId: 12` immediately to fetch unprocessed **Same Day Orders** and schedules the next jittered refresh cycle for the remainder of the active window.

#### Scenario: [EDGE-HYB-03] Defer boundary-wakeup reload under Idle Guard when seller is actively interacting with the Orders tab
- GIVEN the `13:30` schedule-boundary alarm fires while `tabId: 12` is active in a focused window and the seller interacted with `tabId: 12` `10` seconds ago (within the `30`-second **Idle Guard**)
- WHEN `tab-refresh-coordinator.ts` handles the boundary alarm
- THEN it defers reloading `tabId: 12` for the remaining `20` seconds of the **Idle Guard** window and records `lastRefreshDeferredByIdleGuard: true` in **Health Status**.

#### Scenario: [ERR-HYB-03] Handle schedule-boundary alarm cleanly when monitoring was disabled or session expired before wakeup
- GIVEN a schedule-boundary alarm was scheduled for `13:30`, and before `13:30` the seller toggled `monitoringEnabled: false` or the Shopee session transitioned to `expired`
- WHEN the `13:30` boundary alarm fires
- THEN `tab-refresh-coordinator.ts` clears refresh alarms, performs zero tab reloads, and leaves the `!` session-expired or disabled state intact.

### Requirement: Session Expired Alert & Automatic Authentication Recovery
The `src/core/shopee-parser.ts`, `src/background/event-pipeline.ts`, and `src/background/tab-refresh-coordinator.ts` modules MUST detect unauthenticated Seller Center states—including redirects to `/account/signin` or HTTP `401`/`403` responses—persist session state in `chrome.storage.local`, emit a one-time **Session Expired Alert** to Desktop Notification, Telegram DM (if enabled), and **WhatsApp Group** (if enabled, using the same concise Indonesian wording as Telegram DM), set the extension badge to `!`, pause automatic Orders tab refreshes, and automatically reset session health and resume refreshes upon observing an authenticated Seller Center response.

#### Scenario: [SESS-01] Emit one-time Session Expired Alert, set `!` badge, and pause auto-refresh on auth loss
- GIVEN monitoring is active and the seller's Shopee session is currently marked authenticated
- WHEN a **Monitored Tab** redirects to `/account/signin` or intercepts an HTTP `401` or `403` Seller Center API response
- THEN `event-pipeline.ts` persists session state as `expired` in `chrome.storage.local`, emits exactly one **Session Expired Alert** via Desktop Notification and (if enabled) Telegram DM and **WhatsApp Group**, sets the extension badge text to `!`, and instructs `tab-refresh-coordinator.ts` to pause scheduled Orders tab auto-refresh alarms
- AND updates Popup **Health Status** to reflect that re-login is required.

#### Scenario: [SESS-02] Automatically recover session state and resume auto-refresh after re-login
- GIVEN the session state is currently `expired`, the badge displays `!`, and auto-refresh is paused
- WHEN the seller signs back into Shopee Seller Center and any **Monitored Tab** emits a valid authenticated HTTP `200` Seller Center response
- THEN `event-pipeline.ts` persists session state as `authenticated`, clears the `!` badge, resumes scheduled Orders tab auto-refresh alarms, and records a session-recovery event in the diagnostic log.

#### Scenario: [EDGE-SESS-01] Suppress duplicate Session Expired Alerts across repeated signals and Service Worker restarts
- GIVEN the session state is already persisted as `expired` in `chrome.storage.local` and the one-time **Session Expired Alert** has been sent
- WHEN the MV3 Service Worker restarts or additional HTTP `401`/`403` responses or `/account/signin` navigations occur before the seller logs back in
- THEN `event-pipeline.ts` reloads the persisted `expired` state, emits zero additional Desktop, Telegram, or **WhatsApp Group** **Session Expired Alerts**, and keeps auto-refresh paused until authentication recovers.

#### Scenario: [ERR-SESS-01] Preserve badge, refresh pause, and Desktop alert if Telegram fails during Session Expired Alert
- GIVEN Telegram DM is enabled, but `api.telegram.org` is unreachable when the seller's Shopee session expires
- WHEN `event-pipeline.ts` handles the unauthenticated Seller Center transition
- THEN the `!` badge, Orders auto-refresh pause, Popup **Health Status** warning, and Desktop Notification **Session Expired Alert** still execute immediately while Telegram failure is logged independently.

#### Scenario: [SESS-03] Deliver one-time Session Expired Alert to WhatsApp Group in parallel with Desktop Notification and Telegram DM
- GIVEN monitoring is active, session state is `authenticated`, and **WhatsApp Group** is enabled (either alone or alongside Telegram DM)
- WHEN a **Monitored Tab** redirects to `/account/signin` or intercepts an HTTP `401`/`403` Seller Center response
- THEN `event-pipeline.ts` persists session state as `expired`, pauses Orders auto-refresh, sets the `!` badge, and dispatches exactly one **Session Expired Alert** to **WhatsApp Group** using the concise Indonesian message (`⚠️ SESI SHOPEE SELLER BERAKHIR`, store label/region, pause notice, and Orders re-login URL) in parallel with Desktop Notification and (if enabled) Telegram DM.

#### Scenario: [EDGE-SESS-02] Suppress duplicate WhatsApp Session Expired Alerts across repeated signals and Service Worker restarts
- GIVEN session state is already persisted as `expired` in `chrome.storage.local` and the one-time **Session Expired Alert** has already been dispatched
- WHEN the MV3 Service Worker restarts or additional HTTP `401`/`403` responses or `/account/signin` navigations occur before re-login
- THEN `event-pipeline.ts` emits zero additional **WhatsApp Group**, Telegram DM, or Desktop **Session Expired Alerts** until the session recovers to `authenticated` and later expires again.

#### Scenario: [ERR-SESS-02] Preserve badge, refresh pause, Desktop alert, and Telegram alert if WhatsApp fails during Session Expired Alert
- GIVEN Telegram DM and **WhatsApp Group** are both enabled, and the **WhatsApp Gateway** is unreachable or lacks host permission when the Shopee session expires
- WHEN `event-pipeline.ts` handles the unauthenticated Seller Center transition
- THEN the `!` badge, Orders auto-refresh pause, Popup **Health Status** warning, Desktop Notification, and Telegram DM **Session Expired Alert** all execute immediately while the WhatsApp failure is logged independently with secrets redacted.

### Requirement: Desktop Notifications, Click Focus Routing & Offscreen Audio Playback
The `src/adapters/chrome-notifications.ts`, `src/background/notification-router.ts`, `src/adapters/chrome-offscreen.ts`, `src/offscreen/offscreen.html`, and `src/offscreen/audio-player.ts` modules SHALL deliver interactive, PII-free Desktop Notifications for **Instant Orders** (`🚨 ORDER INSTANT BARU`) and **Same Day Orders** (`📦 ORDER SAME DAY`) that focus the Chrome window, activate an open Orders **Monitored Tab** (or open the default **Seller Region** Orders URL if closed), and dismiss the notification upon click; and SHALL play two distinct built-in audio assets—`public/audio/instant-order.wav` (`"instant-order"`) and `public/audio/same-day-order.wav` (`"same-day-order"`)—via a `chrome.offscreen` (`AUDIO_PLAYBACK`) document honoring per-tier volume (`0–100%`, default `80`) and repeat count (default `2` for **Instant Order**, `1` for **Same Day Order**).

#### Scenario: [NOTIF-01] Focus Chrome window, activate matching Orders Monitored Tab, and dismiss Desktop Notification on click
- GIVEN an **Instant Order** or **Same Day Order** Desktop Notification is displayed and an Orders **Monitored Tab** exists in a background Chrome window
- WHEN the seller clicks the Desktop Notification
- THEN `notification-router.ts` focuses that Chrome window, activates the Orders **Monitored Tab**, and calls `chrome.notifications.clear` to dismiss the notification.

#### Scenario: [NOTIF-02] Open default Seller Center Orders URL when clicking a Desktop Notification whose Monitored Tab was closed
- GIVEN an **Instant Order** or **Same Day Order** Desktop Notification was emitted and the seller subsequently closed all Orders **Monitored Tabs**
- WHEN the seller clicks the Desktop Notification
- THEN `notification-router.ts` opens the active **Seller Region** Orders URL (`https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc`) in a focused Chrome window and dismisses the notification.

#### Scenario: [ERR-NOTIF-01] Fall back to opening default Seller Region URL if the target Monitored Tab closes mid-click
- GIVEN `notification-router.ts` locates a matching Orders **Monitored Tab**, but the tab closes before `chrome.tabs.update` executes and the focus call rejects
- WHEN the click handler catches the missing-tab rejection
- THEN it opens the default **Seller Region** Orders URL in a focused window and still calls `chrome.notifications.clear` without leaving an unhandled error.

#### Scenario: [AUD-01] Play distinct built-in audio via offscreen document for Instant Order and Same Day Order
- GIVEN Audio Alert is enabled with **Instant Order** volume `90`% / repeat `2` and **Same Day Order** volume `70`% / repeat `1`
- WHEN an **Instant Order** alert and a **Same Day Order** alert dispatch
- THEN `chrome-offscreen.ts` ensures a single `chrome.offscreen` document (`offscreen.html`) with reason `AUDIO_PLAYBACK` exists and sends typed playback commands selecting `"instant-order"` (`public/audio/instant-order.wav`) at volume `0.9` with `repeatCount: 2` and `"same-day-order"` (`public/audio/same-day-order.wav`) at volume `0.7` with `repeatCount: 1`.

#### Scenario: [ERR-AUD-01] Isolate offscreen audio failures so Desktop and Telegram Alert Channels still succeed
- GIVEN `chrome.offscreen.createDocument` or audio playback rejects due to an OS audio device error, missing/corrupt `same-day-order.wav` or `instant-order.wav` element error, or unsupported audio context state
- WHEN an **Instant Order** or **Same Day Order** alert dispatches across all enabled **Alert Channels**
- THEN the audio adapter catches and logs the playback error to the diagnostic log without aborting Desktop Notification or Telegram DM delivery.

#### Scenario: [EDGE-AUD-01] Serialize concurrent offscreen document creation and skip silent volume cleanly
- GIVEN no offscreen document exists yet and an **Instant Order** and a **Same Day Order** alert trigger concurrently (or an alert is configured with volume `0`%)
- WHEN `chrome-offscreen.ts` processes the playback requests
- THEN concurrent callers share a single in-flight `createDocument` guard so Chrome never rejects with a duplicate offscreen document error
- AND a `0`% volume alert skips audio playback cleanly without creating an unnecessary audio error.

### Requirement: Direct Telegram Bot DM Delivery, Bounded Retry & Fail-Fast Diagnostics
The `src/core/telegram-client.ts`, `src/core/alert-policy.ts`, and `src/background/telegram-dispatcher.ts` modules SHALL send Telegram DMs directly from the MV3 Service Worker to `https://api.telegram.org/bot<TOKEN>/sendMessage` using concise, PII-free dash-bulleted order templates (`🚨 ORDER INSTANT BARU` for **Instant Order** and `📦 ORDER SAME DAY` for **Same Day Order**, with `(N order)` batch suffix when `N > 1`, `- No. Pesanan:`, `- Kurir:`, optional `- Batas Pickup:`, and optional `- Produk:`, omitting `Waktu:` and `Buka Pesanan:` lines), execute bounded retry up to 3 total attempts via `chrome.alarms` exponential backoff on network/offline errors, HTTP `5xx`, or HTTP `429` (honoring `retry_after`), and fail fast immediately on HTTP `400`/`401`/`403` with actionable, secret-redacted diagnostics.

#### Scenario: [TG-01] Deliver actionable Instant Order and Same Day Order Telegram DMs directly with zero buyer PII
- GIVEN Telegram DM is enabled with valid Bot Token and Chat ID stored in `chrome.storage.local`
- WHEN an **Instant Order** (`261127D3T4TA0C`, `GoSend Instant`, `Atur pickup dalam 58m 36d`, `Kopi Arabika 250g (x2)`) or a **Same Day Order** (`261127SD0001`, `SPX Same Day`, `Atur pickup sebelum 15:00`, `Matcha Latte 1L (x1)`) is dispatched
- THEN `telegram-dispatcher.ts` calls `fetch("https://api.telegram.org/bot<TOKEN>/sendMessage", { method: "POST", ... })` with concise message body containing `🚨 ORDER INSTANT BARU` (for Instant) or `📦 ORDER SAME DAY` (for Same Day), `- No. Pesanan:`, `- Kurir:`, optional `- Batas Pickup:` and `- Produk:` lines (without `Waktu:` or `Buka Pesanan:` lines) and zero buyer phone numbers or street addresses
- AND HTTP `200` updates **Health Status** last Telegram delivery status to healthy.

#### Scenario: [TG-02] Retry transient Telegram network and HTTP 5xx failures up to 3 attempts via `chrome.alarms`
- GIVEN a Telegram `sendMessage` request for an **Instant Order** or **Same Day Order** (`📦 ORDER SAME DAY`, `eventKind: "same-day-order"`) **Alert Batch** fails with a network TypeError (offline) on attempt 1 and HTTP `503` on attempt 2 (and any stale legacy `"incoming-chat"` pending job in storage is ignored safely)
- WHEN `telegram-client.ts` classifies each failure
- THEN `telegram-dispatcher.ts` persists the pending delivery job in `chrome.storage.local` and schedules exponential backoff retries via `chrome.alarms` for attempts 2 and 3
- AND if attempt 3 also fails, retries stop permanently at 3 attempts and record a redacted delivery-exhausted error in **Health Status** and the diagnostic log without aborting Desktop or Audio alerts.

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
The `src/ui/popup/*` and `src/ui/options/*` modules SHALL be implemented in frameworkless HTML, modern CSS, and strict TypeScript, extending the Popup with a **WhatsApp Group** delivery status row inside **Health Status** (`Unconfigured`, `Idle`, `Healthy (HH:MM:SS)`, `Retrying`, `Error`, or `Unavailable` when degraded) and a separate *Test WhatsApp* button with inline pass/fail feedback (functional even outside scheduled hours, while keeping channel enable toggle and gateway credential inputs in Options); and extending the Options page with a dedicated **WhatsApp Group** section containing an enable/disable toggle, **Gateway URL** input, **Username** input, masked **Password** input with show/hide reveal toggle, **Target Group / Phone ID (`phone`)** input, *Test WhatsApp* button with inline feedback, dynamic per-origin Chrome host permission request on explicit save or test (blocking or reverting cleanly when denied), and secret-redacted diagnostic log rendering that redacts **WhatsApp Gateway** passwords, base64 Basic Auth strings, and `Authorization` headers alongside Telegram Bot Tokens and buyer PII.

#### Scenario: [UI-01] Display real-time Health Status, order-tier toggles, concise schedule states, quick-open Orders button, and manual tests in Popup
- GIVEN the seller opens the extension Popup while an Orders **Monitored Tab** is open, session state is `authenticated`, the last Telegram send succeeded, **Instant Order** is active (`24/7`), and **Same Day Order** is outside its custom `13:30–14:00` **Same Day Window**
- WHEN `popup.ts` loads state from `chrome.storage.local` and requests current **Health Status** from the Service Worker
- THEN the Popup renders the Master On/Off toggle, **Instant Order** and **Same Day Order** quick toggles (with zero Incoming Chat toggle), real-time **Health Status** (Orders tab open with zero Webchat tab row, login session state, concise per-tier schedule status such as `Aktif (24/7)`, `Aktif (HH:MM–HH:MM)`, `Di luar jadwal (13:30–14:00)` without `"Menunggu"`, and `Nonaktif`, last check timestamp, last Telegram status, and last WhatsApp status), the *"Buka Daftar Pesanan"* button targeting `/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc`, separate *Test Desktop & Audio*, *Test Telegram*, and *Test WhatsApp* buttons, and an Options link
- AND clicking *Test Desktop & Audio* triggers only Desktop Notification + Offscreen Audio without sending a Telegram DM or WhatsApp message, whereas clicking *Test Telegram* sends a test DM via the Service Worker and displays the pass/fail result inline, both remaining functional even while a tier is outside its scheduled hours.

#### Scenario: [UI-02] Manage credentials, timing, independent tier schedules, audio previews, and opt-in Seller Regions in the Options page
- GIVEN the seller opens the Options page
- WHEN the seller enters a Telegram Bot Token (masked by default with a show/hide reveal toggle) and Chat ID, adjusts Orders refresh interval (`30–600s`) and **Idle Guard** window (`0–300s`), configures **Instant Order** schedule (`instantScheduleEnabled`, weekdays, `HH:MM` start/end) and audio (`instantOrderVolume`, `instantOrderRepeats`, preview), configures **Same Day Order** schedule (`sameDayScheduleEnabled`, weekdays, `HH:MM` start/end) and audio (`sameDayOrderVolume`, `sameDayOrderRepeats`, preview), and saves
- THEN `options.ts` validates all inputs against the `src/core/config.ts` Zod schema, persists them to `chrome.storage.local`, triggers the respective offscreen audio preview (`"instant-order"` or `"same-day-order"`) on click, reflects live opt-in **Seller Region** permission toggles, and renders zero chat-monitoring controls.

#### Scenario: [UI-03] Render a bounded 20-entry FIFO diagnostic event and error log with redacted secrets
- GIVEN 25 diagnostic events and errors (including a Telegram `401` failure URL containing the Bot Token) have been recorded over time
- WHEN the seller views the diagnostic log section on the Options page
- THEN only the 20 most recent entries are retained and rendered in reverse chronological order
- AND no raw Bot Token, WhatsApp password, base64 credential string, `Authorization` header, or buyer PII appears in any rendered log entry.

#### Scenario: [ERR-UI-01] Block invalid settings, malformed schedules, and surface inline errors on failed Test Telegram
- GIVEN the seller enters a refresh interval of `10` seconds (below `30`s), enters a malformed **Same Day Window** or **Instant Order** schedule time (`"99:00"`) or equal start/end (`"13:30"` and `"13:30"`), unchecks all weekdays for a schedule, or clicks *Test Telegram* while Bot Token or Chat ID is empty
- WHEN the seller submits the form or clicks *Test Telegram*
- THEN `options.ts` prevents persisting invalid values, highlights inline per-field validation guidance, and avoids sending an unconfigured request to `api.telegram.org`.

#### Scenario: [EDGE-UI-01] Revert denied Seller Region toggle in Options and show degraded Health Status in Popup on Service Worker failure
- GIVEN the seller toggles an opt-in **Seller Region** checkbox in Options and cancels Chrome's permission prompt, OR the Popup's runtime status query fails while waking the Service Worker
- WHEN the respective UI controller handles the result
- THEN `options.ts` immediately reverts the checkbox to unchecked and displays inline permission-denied guidance without persisting the region
- AND `popup.ts` renders a non-crashing degraded **Health Status** indicator while preserving quick toggles and the *"Buka Daftar Pesanan"* button.

#### Scenario: [UI-04] Display WhatsApp delivery status in Popup Health Status and execute Test WhatsApp independently outside scheduled hours
- GIVEN the seller opens the Popup while **Health Status** reports `whatsapp.status: "healthy"` (or `"unconfigured"`, `"idle"`, `"retrying"`, `"error"`, including an error string containing `"secret-pass-123"` or `"Authorization: Basic YWRtaW46c2VjcmV0LXBhc3MtMTIz"`) and custom **Monitoring Schedules** are currently outside active hours
- WHEN `popup.ts` renders **Health Status** and the seller clicks the separate *Test WhatsApp* button
- THEN the Popup renders the WhatsApp delivery status row alongside Telegram status with all WhatsApp secrets redacted as `[REDACTED]` and without exposing WhatsApp credential inputs or enable toggles in the Popup
- AND clicking *Test WhatsApp* sends `ssn:test-whatsapp` to the Service Worker, displays secret-redacted inline pass/fail feedback, and refreshes **Health Status** without sending a Telegram DM or triggering Desktop/Audio tests.

#### Scenario: [UI-05] Configure WhatsApp Group credentials with masked password reveal, user-gesture host permission grant, and Test WhatsApp in Options
- GIVEN the seller opens the Options page
- WHEN the seller enables **WhatsApp Group**, enters **Gateway URL** `"https://gateway.example.com"`, **Username** `"admin"`, **Password** `"secret-pass-123"` (masked `type="password"` by default with a show/hide toggle), and **Target Group / Phone ID (`phone`)** `"120363000000000000@g.us"`, grants Chrome's per-origin host permission prompt for `"https://gateway.example.com/*"` (invoked before storage writes to preserve Chrome's user gesture; skipped when saving with `whatsappEnabled: false`), and clicks Save or *Test WhatsApp*
- THEN `options.ts` validates inputs against `src/core/config.ts`, persists settings exclusively to `chrome.storage.local`, sends `ssn:test-whatsapp` on *Test WhatsApp*, and displays inline pass/fail feedback
- AND all diagnostic log entries rendered in Options preserve actionable WhatsApp error summaries while redacting `"secret-pass-123"`, `"admin:secret-pass-123"`, its base64 encoding, embedded URL credentials, and any `Authorization: Basic ...` header as `[REDACTED]`.

#### Scenario: [ERR-UI-02] Block invalid WhatsApp settings and unconfigured Test WhatsApp inline in Options
- GIVEN the seller enters a non-HTTPS remote URL (`"http://gateway.example.com"` or `"http://localhost.evil.com"`), half-filled Basic Auth (`whatsappUsername: "admin"`, `whatsappPassword: ""`), or malformed target `phone` (`"invalid group"`), OR clicks *Test WhatsApp* with empty Gateway URL or Target `phone`
- WHEN the seller submits the Options form or clicks *Test WhatsApp*
- THEN `options.ts` prevents persisting invalid values, highlights inline per-field validation errors, and avoids requesting host permissions or sending a test request to the Service Worker.

#### Scenario: [EDGE-UI-02] Gate concurrent Save or Test WhatsApp prompts, handle denied host permission cleanly in Options, and render degraded Popup Health Status
- GIVEN the seller enables **WhatsApp Group** with `"https://gateway.example.com"` in Options and triggers Save or *Test WhatsApp* (including repeated clicks while Chrome's permission prompt is in flight) and denies the prompt, OR the Popup's `ssn:get-health-status` request fails while waking the Service Worker
- WHEN the respective UI controller handles the result
- THEN `options.ts` prevents duplicate concurrent permission prompts or duplicate `ssn:test-whatsapp` calls while in flight, does not persist an unpermitted enabled WhatsApp state (nor fire an unpermitted test request) on denial, and displays actionable inline permission-denied guidance
- AND `popup.ts` renders `"Unavailable"` for the WhatsApp **Health Status** row in degraded mode without crashing while keeping quick toggles and *"Buka Daftar Pesanan"* functional.

### Requirement: Same Day Order Detection, Tier Filtering & PII-Free Extraction
The `src/core/contracts.ts` and `src/core/shopee-parser.ts` modules MUST define `SameDayOrderEvent` (`SameDayOrderEventSchema`, `kind: "same-day-order"`) and parse untrusted intercepted Shopee Seller Center network responses (and lightweight DOM fallback snapshots via `parseDomFallbackSnapshot`) to emit typed **Same Day Order** **Monitored Events** strictly for confirmed paid orders in *Perlu Dikirim -> Perlu diproses* (`type=toship&source=to_process`) awaiting pickup arrangement whose shipping service matches `Same Day` or `Sameday` case-insensitively (such as `GoSend Same Day`, `GrabExpress Same Day`, `SPX Same Day`, or `Anteraja Same Day`), strictly excluding **Instant Order** tier couriers, *Telah diproses* (`processed`), and *Belum Bayar* (`unpaid`) orders, and NEVER extracting or emitting buyer PII (`buyer_phone`, `shipping_address`, phone numbers, or street addresses).

#### Scenario: [SD-01] Parse a qualified Same Day Order from an intercepted network response without buyer PII
- GIVEN an intercepted Shopee Seller Center Orders API JSON payload for `type=toship&source=to_process` contains a paid order `order_sn: "261127SD0001"` awaiting pickup arrangement with shipping service `"GoSend Same Day"`, pickup SLA text `"Atur pickup sebelum 15:00"`, item summary `"Matcha Latte 1L (x1)"`, and raw buyer fields `buyer_phone: "+628123456789"` and `shipping_address: "Jl. Gatot Subroto No. 88"`
- WHEN `parseInterceptedPayload` validates and parses the payload
- THEN it emits a typed `SameDayOrderEvent` containing `kind: "same-day-order"`, `orderSn: "261127SD0001"`, `shippingService: "GoSend Same Day"`, `pickupSla: "Atur pickup sebelum 15:00"`, and `itemSummary: "Matcha Latte 1L (x1)"`
- AND the emitted event object contains neither `buyer_phone` nor `shipping_address` nor any buyer phone or street address string anywhere in its fields.

#### Scenario: [SD-02] Partition Instant and Same Day Orders cleanly while excluding processed and unpaid orders
- GIVEN an intercepted Shopee Seller Center Orders API payload contains four orders:
- WHEN `parseInterceptedPayload` filters the batch
- THEN it emits exactly one `InstantOrderEvent` (`"261127INST01"`) and one `SameDayOrderEvent` (`"261127SD0002"`)
- AND emits zero events for `"261127PROC03"` and `"261127UNPD04"`.

#### Scenario: [SD-03] Extract Same Day Orders via lightweight DOM fallback and scrub buyer PII
- GIVEN Shopee Seller Center modifies its internal Orders API JSON schema so `parseInterceptedPayload` finds no recognizable order array
- WHEN `parseDomFallbackSnapshot` processes a *Perlu diproses* (`type=toship&source=to_process`) DOM snapshot containing a visible row with `No. Pesanan: 261127SDDOM1`, shipping label `"GrabExpress Same Day"`, SLA `"Atur pickup sebelum 16:00"`, and accidental buyer text `"Telp: +628111222333, Jl. Merdeka 5"`
- THEN `parseDomFallbackSnapshot` emits a valid `SameDayOrderEvent` with `orderSn: "261127SDDOM1"`, `shippingService: "GrabExpress Same Day"`, `detectionSource: "dom-fallback"`, and scrubbed optional fields containing zero buyer phone numbers or street addresses.

#### Scenario: [ERR-SD-01] Reject non-to-process DOM snapshots and malformed Same Day order records cleanly
- GIVEN an intercepted order list contains an object missing `order_sn` alongside `"SPX Same Day"`, OR a DOM fallback snapshot is captured on a *Telah diproses* (`source=processed`) URL containing a Same Day row
- WHEN `parseInterceptedPayload` or `parseDomFallbackSnapshot` evaluates the input
- THEN it discards the invalid or non-to-process items with non-fatal diagnostics and emits zero `SameDayOrderEvent` records without throwing.

#### Scenario: [EDGE-SD-01] Match Same Day and Sameday courier variants case-insensitively with absent optional metadata
- GIVEN an intercepted *Perlu diproses* payload contains qualified paid orders using `"GoSend Same Day"`, `"GrabExpress Sameday"`, `"SPX SAME DAY"`, and `"Anteraja Same Day"` where `pickupSla` and `itemSummary` are omitted
- WHEN `parseInterceptedPayload` processes the payload
- THEN all four orders emit valid `SameDayOrderEvent` records with `pickupSla: undefined` and `itemSummary: undefined`
- AND none of them are misclassified as `InstantOrderEvent` records.

#### Scenario: [EDGE-SD-02] Exclude standard non-Same-Day couriers and prevent product-name Instant overlap in DOM and network parsing
- GIVEN an intercepted *Perlu diproses* payload (or DOM fallback snapshot row) contains a paid order using standard courier `"JNE Reguler"` / `"SPX Standard"` and a paid order with shipping service `"GoSend Sameday"` whose product summary contains `"Kopi Instant 100g (x2)"`
- WHEN `parseInterceptedPayload` or `parseDomFallbackSnapshot` evaluates the input
- THEN the standard courier order emits zero `InstantOrderEvent` and zero `SameDayOrderEvent` records
- AND the `"GoSend Sameday"` order emits strictly one `SameDayOrderEvent` and zero `InstantOrderEvent` records.

### Requirement: Independent Monitoring Schedules & Off-Hours Instant Persistence
The `src/core/monitoring-schedule.ts`, `src/core/contracts.ts`, `src/core/config.ts`, and `src/background/event-pipeline.ts` modules MUST evaluate independent local-time **Monitoring Schedules** for **Instant Orders** (`instantScheduleEnabled` defaulting to `false` = 24/7 active, `instantScheduleDays` defaulting to `[0,1,2,3,4,5,6]`, `instantScheduleStartTime` defaulting to `"08:00"`, `instantScheduleEndTime` defaulting to `"17:00"`) and **Same Day Orders** (`sameDayScheduleEnabled` defaulting to `false` = 24/7 active, `sameDayScheduleDays` defaulting to `[0,1,2,3,4,5,6]`, `sameDayStartTime` defaulting to `"13:30"`, `sameDayEndTime` defaulting to `"14:00"`), support cross-midnight time ranges (`start > end`), reject malformed `HH:MM` strings, empty weekday lists, or `start === end` equal endpoints, and MUST suppress **Instant Order** alerts outside the active Instant schedule WITHOUT resetting `ordersBaselineSeeded` or `seenOrders` so any un-alerted **Instant Order** that arrived off-hours and remains in *Perlu diproses* alerts once when the Instant schedule transitions back to active while previously alerted `order_sn` remain suppressed.

#### Scenario: [SCHED-01] Evaluate independent active schedules for Instant Order and Same Day Order in local browser time
- GIVEN `instantScheduleEnabled: true` with `instantScheduleDays: [1,2,3,4,5]`, `08:00–17:00`, and `sameDayScheduleEnabled: true` with `sameDayScheduleDays: [0,1,2,3,4,5,6]`, `13:30–14:00`
- WHEN `evaluateMonitoringSchedule` evaluates local timestamps on a Monday at `10:15`, Monday at `13:45`, and Monday at `18:00`
- THEN at `10:15` **Instant Order** is active and **Same Day Order** is inactive; at `13:45` both tiers are active; and at `18:00` both tiers are outside their active schedules.

#### Scenario: [SCHED-02] Suppress Instant Orders off-hours without discarding Baseline Snapshot or seenOrders, and alert un-alerted orders on schedule resume
- GIVEN `instantOrderEnabled: true`, `instantScheduleEnabled: true` (`08:00–17:00`), `ordersBaselineSeeded: true`, and `seenOrders` already contains `"261127ALERTED1"`
- WHEN a new **Instant Order** `"261127OFFHOUR1"` is observed in *Perlu diproses* at `18:10` (outside the Instant schedule), and subsequently at `08:00` the next morning the active Orders payload still contains both `"261127ALERTED1"` and `"261127OFFHOUR1"`
- THEN at `18:10` zero alerts fire, `ordersBaselineSeeded` remains `true`, and `"261127OFFHOUR1"` is NOT added to `seenOrders`
- AND at `08:00` `"261127OFFHOUR1"` is persisted to `seenOrders` and alerts exactly once across enabled **Alert Channels**, while `"261127ALERTED1"` remains suppressed.

#### Scenario: [SCHED-03] Support cross-midnight schedule windows accurately across weekday boundaries
- GIVEN `instantScheduleEnabled: true` with `instantScheduleDays: [5]` (Friday only) and cross-midnight range `instantScheduleStartTime: "22:00"`, `instantScheduleEndTime: "06:00"`
- WHEN `evaluateMonitoringSchedule` evaluates Friday `02:15` (preceding Thursday inactive), Friday `23:30`, Saturday `02:15`, and Saturday `06:00` local time
- THEN Friday `23:30` and Saturday `02:15` resolve as active (belonging to Friday's cross-midnight window)
- AND Friday `02:15` and Saturday `06:00` resolve as outside the active schedule (half-open interval `[start, end)`).

#### Scenario: [EDGE-SCHED-01] Treat `instantScheduleEnabled: false` and `sameDayScheduleEnabled: false` as 24/7 active regardless of start and end timestamps
- GIVEN `instantOrderEnabled: true` with `instantScheduleEnabled: false` (`08:00–17:00`) and `sameDayEnabled: true` with `sameDayScheduleEnabled: false` (`13:30–14:00`)
- WHEN `evaluateMonitoringSchedule` evaluates `03:00` local time on any weekday
- THEN both **Instant Order** and **Same Day Order** tiers evaluate as active (`mode: "always-on"`, 24/7) and deliver alerts normally.

#### Scenario: [EDGE-SCHED-02] Compute next local schedule boundary wakeup timestamp accurately including cross-midnight and next-week wraps
- GIVEN `sameDayEnabled: true`, `sameDayScheduleEnabled: true` with `sameDayScheduleDays: [1,3,5]` and `sameDayStartTime: "13:30"`, `sameDayEndTime: "14:00"`
- WHEN `computeNextScheduleBoundaryMs` runs on Friday at `14:05` local time
- THEN it returns the exact local epoch timestamp for the upcoming Monday `13:30` start boundary.

#### Scenario: [EDGE-SCHED-03] Return window end boundary when active and null when both tiers are disabled
- GIVEN `instantOrderEnabled: true`, `instantScheduleEnabled: true` with cross-midnight `[5]` `22:00–06:00`, and `sameDayEnabled: false`
- WHEN `computeNextScheduleBoundaryMs` evaluates Saturday `02:15` local time (inside Friday's active window), and subsequently evaluates when both `instantOrderEnabled: false` and `sameDayEnabled: false`
- THEN at Saturday `02:15` it returns the upcoming Saturday `06:00` end-boundary timestamp
- AND when both tiers are disabled it returns `null`.

#### Scenario: [ERR-SCHED-01] Reject malformed HH:MM times, equal start/end times, invalid weekdays, and empty weekday arrays
- GIVEN a configuration update supplies `sameDayStartTime: "25:99"` (or `"8:00"`), `instantScheduleStartTime: "09:00"` with `instantScheduleEndTime: "09:00"`, `instantScheduleDays: [7]`, or `sameDayScheduleDays: []`
- WHEN `src/core/config.ts` (`validateConfigUpdate`) validates the configuration payload
- THEN validation fails with explicit per-field errors without persisting the malformed schedule values.

#### Scenario: [ERR-SCHED-02] Recover corrupted schedule fields in storage independently without wiping valid Telegram credentials
- GIVEN `chrome.storage.local` contains valid `telegramBotToken` and `telegramChatId` alongside corrupted `sameDayStartTime: "invalid"` and `sameDayScheduleDays: [9]`
- WHEN `parseConfigWithRecovery` loads stored configuration
- THEN it restores safe schema defaults (`sameDayStartTime: "13:30"`, `sameDayScheduleDays: [0,1,2,3,4,5,6]`) with a config-recovery diagnostic entry
- AND preserves the valid `telegramBotToken` and `telegramChatId` intact.

### Requirement: Same Day Window Daily Deduplication Without Baseline Suppression
The `src/core/dedup-engine.ts` and `src/background/event-pipeline.ts` modules MUST implement **Same Day Window** daily deduplication (`evaluateSameDayOrdersBatch` and `seenSameDayOrders` in `DedupStateSchema`) in accordance with ADR-0007: outside an enabled custom **Same Day Window** (or when `sameDayEnabled: false`), **Same Day Orders** MUST emit zero alerts and MUST NOT be recorded in `seenSameDayOrders`; when **Same Day Order** monitoring is active (`24/7` while `sameDayScheduleEnabled: false`, or inside the custom **Same Day Window** in local browser time while `sameDayScheduleEnabled: true`), ALL unprocessed **Same Day Orders** in *Perlu diproses* (including orders received earlier in the day before `sameDayStartTime` when a custom window is enabled) MUST bypass **Baseline Snapshot** suppression, trigger alerts at most once per `order_sn` per local calendar day (`YYYY-MM-DD`) via write-before-emit persistence in `chrome.storage.local`, and prune stale prior-day `seenSameDayOrders` entries.

#### Scenario: [SD-DEDUP-01] Suppress Same Day Orders before window start and surface pre-existing morning orders when Same Day Window opens
- GIVEN `sameDayEnabled: true` and `sameDayScheduleEnabled: true` with **Same Day Window** `13:30–14:00` local time, and two unprocessed **Same Day Orders** (`"261127AM001"`, `"261127AM002"`) are observed in *Perlu diproses* at `10:00`
- WHEN `event-pipeline.ts` processes an Orders payload at `10:00` and subsequently processes `"261127AM001"`, `"261127AM002"`, and a newly arrived `"261127PM003"` at `13:30`
- THEN at `10:00` zero Same Day alerts fire and neither `"261127AM001"` nor `"261127AM002"` is recorded in `seenSameDayOrders`
- AND at `13:30` all three orders (`"261127AM001"`, `"261127AM002"`, `"261127PM003"`) bypass **Baseline Snapshot** suppression, persist with local date key `"YYYY-MM-DD"`, and emit alerts across all enabled **Alert Channels**.

#### Scenario: [SD-DEDUP-02] Deduplicate Same Day Orders within the same local calendar day across refresh cycles and Service Worker restarts
- GIVEN `"261127SD001"` was alerted during the `13:30–14:00` window on `2026-11-27` and persisted in `seenSameDayOrders`
- WHEN the MV3 Service Worker restarts and re-observes `"261127SD001"` alongside new order `"261127SD002"` at `13:42` on `2026-11-27`
- THEN `event-pipeline.ts` reloads `seenSameDayOrders` from `chrome.storage.local`, suppresses `"261127SD001"`, persists `"261127SD002"` before dispatch, and alerts strictly for `"261127SD002"`.

#### Scenario: [EDGE-SD-DEDUP-01] Re-alert remaining unprocessed Same Day Orders on the next local calendar day while pruning stale prior-day records
- GIVEN `seenSameDayOrders` contains `"261127OLD01"` recorded on `2026-11-26` and `"261127YEST2"` recorded on `2026-11-26`
- WHEN `evaluateSameDayOrdersBatch` evaluates unprocessed Same Day order `"261127YEST2"` inside the `13:30–14:00` window on `2026-11-27`
- THEN stale `2026-11-26` entries are pruned from `seenSameDayOrders`
- AND `"261127YEST2"` is persisted under `2026-11-27` and triggers one alert for the new calendar day.

#### Scenario: [EDGE-SD-DEDUP-02] Isolate Same Day daily deduplication from Instant Order Baseline Snapshot seeding
- GIVEN monitoring has just started inside the `13:30–14:00` **Same Day Window** with `ordersBaselineSeeded: false` and the first Orders payload contains 2 historical **Instant Orders** (`"261127INS1"`, `"261127INS2"`) and 1 unprocessed **Same Day Order** (`"261127SD99"`)
- WHEN `event-pipeline.ts` evaluates the batch
- THEN `"261127INS1"` and `"261127INS2"` are silently absorbed into the **Instant Order** **Baseline Snapshot** (`ordersBaselineSeeded: true`) with zero Instant alerts
- AND `"261127SD99"` immediately triggers a **Same Day Order** alert.

#### Scenario: [EDGE-SD-DEDUP-03] Serialize concurrent Same Day Order arrivals across multiple open Monitored Tabs
- GIVEN two open Orders **Monitored Tabs** on `seller.shopee.co.id` both intercept the same unprocessed **Same Day Order** `"261127SDRACE"` inside the active **Same Day Window** within 100ms of each other
- WHEN `event-pipeline.ts` processes both concurrent messages
- THEN per-**Seller Region** serialization persists `"261127SDRACE"` in `seenSameDayOrders` on the first arrival and suppresses the second tab's duplicate so only one **Same Day Order** alert fires across all **Alert Channels**.

#### Scenario: [EDGE-SD-DEDUP-04] Handle local calendar day rollover at 00:00 during a cross-midnight Same Day Window
- GIVEN a cross-midnight **Same Day Window** (`23:30–00:30` local time) where unprocessed **Same Day Order** `"261127MIDNT1"` alerted at `23:45` on `2026-11-27` (`seenSameDayOrders` entry date `"2026-11-27"`)
- WHEN `event-pipeline.ts` evaluates `"261127MIDNT1"` at `23:55` on `2026-11-27`, then at `00:05` on `2026-11-28`, and again at `00:15` on `2026-11-28`
- THEN `23:55` on `2026-11-27` is suppressed, `00:05` on `2026-11-28` prunes the `2026-11-27` record and alerts once under `"2026-11-28"`, and `00:15` on `2026-11-28` is suppressed.

#### Scenario: [ERR-SD-DEDUP-01] Abort Same Day alert emission when write-before-emit persistence fails
- GIVEN a new **Same Day Order** `"261127SDERR"` is eligible inside the active **Same Day Window**, but `chrome.storage.local.set` rejects with a storage quota or I/O error
- WHEN `event-pipeline.ts` attempts write-before-emit persistence
- THEN it aborts Desktop, Audio, and Telegram dispatch for `"261127SDERR"` and records a deduplication storage error in the diagnostic log.

### Requirement: Baseline Snapshot & Persistent `order_sn` Deduplication
The `src/core/dedup-engine.ts`, `src/background/event-pipeline.ts`, and `src/adapters/chrome-storage.ts` modules SHALL record the first observed batch of **Instant Orders** upon monitoring start or resume silently as a **Baseline Snapshot**, persist seen `order_sn` identifiers in `chrome.storage.local` with a 7-day rolling TTL and maximum 1,000-entry cap before emitting alerts (guaranteeing idempotency across MV3 Service Worker restarts), ignore obsolete chat keys (`baselineUnreadCount`, `lastChatAlertAtMs`, `lastChatMessageId`) cleanly when loading legacy `dedupState` records without wiping `seenOrders`, and preserve `ordersBaselineSeeded` and `seenOrders` across **Instant Order** off-hours schedule pauses.

#### Scenario: [DEDUP-01] Seed initial Instant Orders silently as a Baseline Snapshot
- GIVEN monitoring has just started or resumed from a paused state with no active **Baseline Snapshot** (`ordersBaselineSeeded: false`) for the current session
- WHEN the first Orders batch containing 4 existing **Instant Orders** arrives during an active Instant schedule
- THEN `dedup-engine.ts` records all 4 `order_sn` entries silently with `ordersBaselineSeeded: true` as the **Baseline Snapshot**
- AND returns zero alertable `InstantOrderEvent` items so no startup alert flood occurs.

#### Scenario: [DEDUP-02] Guarantee idempotent `order_sn` deduplication across MV3 Service Worker restarts
- GIVEN `order_sn: "261127D3T4TA0C"` was detected after the **Baseline Snapshot**, persisted to `chrome.storage.local`, and alerted
- WHEN the MV3 Service Worker is terminated by Chrome after 30 seconds of inactivity, wakes on the next refresh cycle, and re-observes `"261127D3T4TA0C"` alongside a new order `"261127NEW99999"`
- THEN `event-pipeline.ts` reloads persisted `order_sn` state from `chrome.storage.local` prior to evaluation, suppresses `"261127D3T4TA0C"`, persists `"261127NEW99999"` before dispatching alerts, and emits an alert strictly for `"261127NEW99999"`.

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

#### Scenario: [EDGE-DEDUP-03] Migrate legacy dedupState containing obsolete chat fields without losing seenOrders or resetting Baseline Snapshot
- GIVEN `chrome.storage.local` contains a legacy `dedupState` object with `ordersBaselineSeeded: true`, valid `seenOrders: [{ orderSn: "261127KEEP01", recordedAtMs: ... }]`, and obsolete chat fields (`baselineUnreadCount: 4`, `lastChatAlertAtMs: 1700000000000`, `lastChatMessageId: "msg-9"`)
- WHEN `parseDedupState` validates the stored object
- THEN it returns `recovered: false` with zero recovery diagnostic entries, strips the legacy chat fields, retains `ordersBaselineSeeded: true` and `"261127KEEP01"`, and defaults `seenSameDayOrders` to `[]`.

#### Scenario: [ERR-DEDUP-01] Abort alert emission when deduplication persistence to `chrome.storage.local` fails
- GIVEN a new **Instant Order** `"261127FAIL0001"` is eligible to alert, but `chrome.storage.local.set` rejects due to a storage quota or I/O error
- WHEN `event-pipeline.ts` attempts the write-before-emit commit
- THEN it aborts alert dispatch across Desktop, Audio, and Telegram channels for that cycle and records a storage error in the diagnostic log
- AND prevents repeated unpersisted alert storms across Service Worker restarts.

#### Scenario: [ERR-DEDUP-02] Recover safely from corrupted deduplication state in `chrome.storage.local`
- GIVEN `chrome.storage.local` contains a malformed or schema-invalid deduplication object (e.g., `seenOrders: "corrupted"` or `seenSameDayOrders: "corrupted"`) when the MV3 Service Worker wakes up
- WHEN `event-pipeline.ts` loads persisted deduplication state through Zod validation
- THEN it discards the corrupted record, resets to an unseeded state (`ordersBaselineSeeded: false`, `seenOrders: []`, `seenSameDayOrders: []`) so the next observed **Instant Order** batch is absorbed silently as a fresh **Baseline Snapshot** (preventing an alert storm), and appends a storage-recovery entry to the diagnostic log.

### Requirement: Always-On Order Trigger Policy, Alert Channel Routing & Alert Batch Coalescing
The `src/core/alert-policy.ts` module SHALL ensure every new qualified **Instant Order** and active-window **Same Day Order** ALWAYS triggers all enabled **Alert Channels** (Desktop Notification, Audio Alert, Telegram DM, **WhatsApp Group**) independently and in parallel regardless of Chrome window focus or active tab visibility, allowing sellers to enable Telegram only, WhatsApp only, or both together; SHALL coalesce multiple new **Instant Orders** into one `🚨 ORDER INSTANT BARU` **Alert Batch** message for Telegram DM and/or **WhatsApp Group**; and SHALL coalesce multiple eligible **Same Day Orders** in the same cycle into a separate `📦 ORDER SAME DAY` **Alert Batch** message for Telegram DM and/or **WhatsApp Group** using the exact concise, PII-free Indonesian template.

#### Scenario: [POL-01] Always trigger all enabled Alert Channels for an Instant Order regardless of focus
- GIVEN Desktop Notification, Audio Alert, and Telegram DM are enabled, the Chrome window is focused, and the seller is actively viewing the Orders **Monitored Tab**
- WHEN a new **Instant Order** `"261127D3T4TA0C"` passes deduplication
- THEN `decideAlertDispatch` schedules delivery to all three enabled **Alert Channels** (Desktop Notification, Audio Alert, and Telegram DM) with zero suppression.

#### Scenario: [POL-04] Coalesce multiple Instant Orders in one cycle into a single Alert Batch Telegram DM
- GIVEN three new unique **Instant Orders** (`"261127A00001"`, `"261127A00002"`, `"261127A00003"`) are detected in the same update cycle
- WHEN `decideAlertDispatch` and `formatTelegramMessage` prepare Telegram delivery
- THEN they coalesce all three orders into exactly one **Alert Batch** Telegram DM headed by `🚨 ORDER INSTANT BARU (3 order)` listing all three `order_sn` values and their shipping services in concise `- Key: Value` lines (omitting `Waktu:` and `Buka Pesanan:` lines)
- AND prevent sending three separate rapid-fire Telegram requests.

#### Scenario: [POL-05] Deliver Same Day Orders across all enabled Alert Channels regardless of focus and coalesce into a separate Alert Batch
- GIVEN Desktop Notification, Audio Alert, and Telegram DM are enabled, the Chrome window is focused on the Orders tab, and an update cycle produces two new **Instant Orders** (`"261127IN01"`, `"261127IN02"`) and two eligible **Same Day Orders** (`"261127SD01"`, `"261127SD02"`)
- WHEN `decideAlertDispatch` and `formatTelegramMessage` build dispatch plans
- THEN zero events are suppressed by active-tab focus
- AND `decideAlertDispatch` emits two separate Telegram **Alert Batches** (`🚨 ORDER INSTANT BARU (2 order)` for Instant and `📦 ORDER SAME DAY (2 order)` for Same Day), two Desktop notification descriptors, and two distinct audio plans (`instant-order` and `same-day-order`).

#### Scenario: [EDGE-POL-01] Honor Master On/Off switch and per-tier quick toggles before routing
- GIVEN Master monitoring is enabled with `instantOrderEnabled: true` and `sameDayEnabled: false` (or `instantOrderEnabled: false` and `sameDayEnabled: true`, or `monitoringEnabled: false`)
- WHEN both an **Instant Order** and a **Same Day Order** arrive
- THEN disabled order tiers emit zero alerts across all **Alert Channels** while enabled tiers continue routing normally (and zero events route when `monitoringEnabled: false`).

#### Scenario: [ERR-POL-01] Skip Telegram dispatch cleanly when enabled without valid credentials while preserving other channels
- GIVEN Desktop Notification, Audio Alert, and Telegram DM are all enabled, but Bot Token or Chat ID is empty or invalid
- WHEN a new **Instant Order** passes deduplication
- THEN `decideAlertDispatch` schedules Desktop Notification and Audio Alert normally, skips the Telegram API call, and emits a configuration-missing diagnostic warning without throwing.

#### Scenario: [POL-06] Route Instant Order and Same Day Order Alert Batches independently to WhatsApp-only or Telegram-and-WhatsApp in parallel
- GIVEN Desktop Notification, Audio Alert, and **WhatsApp Group** are enabled while Telegram DM is disabled (OR both Telegram DM and **WhatsApp Group** are enabled), and an update cycle produces two new **Instant Orders** (`"261127IN01"`, `"261127IN02"`) and two eligible **Same Day Orders** (`"261127SD01"`, `"261127SD02"`) while the Chrome window is focused on the Orders tab
- WHEN `decideAlertDispatch` builds the dispatch plan
- THEN `plan.whatsapp` contains two separate **Alert Batches** (`🚨 ORDER INSTANT BARU (2 order)` for Instant and `📦 ORDER SAME DAY (2 order)` for Same Day) matching the exact concise, PII-free Indonesian template used by Telegram DM
- AND when Telegram DM is disabled `plan.telegram` is empty while `plan.whatsapp` dispatches normally, whereas when both are enabled both `plan.telegram` and `plan.whatsapp` are populated in parallel.

#### Scenario: [EDGE-POL-02] Suppress WhatsApp order routing when monitoring or the specific order tier is disabled
- GIVEN **WhatsApp Group** is configured and enabled, and `monitoringEnabled: false` (or `instantOrderEnabled: false` while `sameDayEnabled: true`)
- WHEN an **Instant Order** and a **Same Day Order** arrive
- THEN disabled tiers emit zero `plan.whatsapp` entries while enabled tiers route normally (and zero `plan.whatsapp` entries emit when `monitoringEnabled: false`).

#### Scenario: [ERR-POL-02] Skip WhatsApp dispatch cleanly when enabled with invalid or incomplete gateway settings while preserving other channels
- GIVEN Desktop Notification, Audio Alert, Telegram DM, and **WhatsApp Group** are enabled, but `whatsappGatewayUrl` is invalid/empty, `whatsappTargetPhone` is empty, or Basic Auth credentials are half-filled
- WHEN a new **Instant Order** passes deduplication
- THEN `decideAlertDispatch` schedules Desktop Notification, Audio Alert, and Telegram DM normally, sets `whatsappSkippedReason: "missing-credentials"`, emits zero `plan.whatsapp` entries, and appends a redacted diagnostic warning without throwing.

### Requirement: Direct WhatsApp Gateway Delivery, Bounded Retry, Host Permission Verification & Secret-Redacted Fail-Fast Diagnostics
The `src/core/whatsapp-client.ts` (new public interface contract), `src/background/whatsapp-dispatcher.ts` (new public interface contract), `src/background/event-pipeline.ts`, and `src/background/service-worker.ts` modules MUST deliver **WhatsApp Group** alerts directly from the MV3 Service Worker by sending `POST <normalizedBaseUrl>/send/message` with `Content-Type: application/json`, JSON body `{ "phone": "<target>", "message": "<text>" }`, and optional `Authorization: Basic <base64(username:password)>` header (included only when both Username and Password are configured, omitted when both are empty), using the exact concise, PII-free Indonesian **Alert Batch** templates (`🚨 ORDER INSTANT BARU` for **Instant Order** and `📦 ORDER SAME DAY` for **Same Day Order**, with `(N order)` batch suffix when `N > 1`, `- No. Pesanan:`, `- Kurir:`, optional `- Batas Pickup:`, and optional `- Produk:`, zero buyer phone numbers or street addresses); MUST verify Chrome host permission for the port-stripped normalized **WhatsApp Gateway** origin prior to sending (including on `sendTestMessage`, which executes single-attempt with `attemptMax: 1` and zero background retries even when `whatsappEnabled: false` or outside **Monitoring Schedules**) and fail fast with zero retries if permission is missing or revoked; MUST execute bounded retry up to 3 total attempts via `chrome.alarms` (`whatsapp-retry:<jobId>`) with exponential backoff on network/offline errors, HTTP `5xx`, or HTTP `429` (honoring `Retry-After` response header in either integer-seconds or RFC HTTP-date format, or JSON `retry_after` hint when present) while persisting pending jobs in `chrome.storage.local` (`pendingWhatsAppJobs`) across Service Worker restarts and serializing concurrent storage mutations; MUST fail fast immediately (zero retries) on permanent HTTP `400`, `401`, `403`, or `404` responses with actionable guidance; MUST isolate WhatsApp delivery failures so Desktop Notification, Audio Alert, and Telegram DM are never aborted or delayed; and MUST redact the Basic Auth password, `username:password` pairs, base64 credential strings, `Authorization` header values, and embedded URL credentials (`://user:pass@`) as `[REDACTED]` in all diagnostic logs, **Health Status**, and UI error responses (avoiding `whatsapp:`/`phone:` colon labels that would cause `LABELED_PII_PATTERN` to erase actionable diagnostic guidance).

#### Scenario: [WA-01] Deliver Instant Order and Same Day Order Alert Batches directly to WhatsApp Gateway with Basic Auth and zero buyer PII
- GIVEN **WhatsApp Group** is enabled in `chrome.storage.local` with `whatsappGatewayUrl: "https://gateway.example.com"`, `whatsappUsername: "admin"`, `whatsappPassword: "secret-pass-123"`, `whatsappTargetPhone: "120363000000000000@g.us"`, and Chrome host permission is granted for `https://gateway.example.com/*`
- WHEN `whatsapp-dispatcher.ts` dispatches an **Instant Order** (`261127D3T4TA0C`, `GoSend Instant`, `Atur pickup dalam 58m 36d`, `Kopi Arabika 250g (x2)`) or a **Same Day Order** (`261127SD0001`, `SPX Same Day`, `Atur pickup sebelum 15:00`, `Matcha Latte 1L (x1)`)
- THEN `sendWhatsAppMessage` executes `POST https://gateway.example.com/send/message` with headers `Content-Type: application/json` and `Authorization: Basic <base64("admin:secret-pass-123")>` and JSON body `{ "phone": "120363000000000000@g.us", "message": "..." }` containing `🚨 ORDER INSTANT BARU` (or `📦 ORDER SAME DAY`), `- No. Pesanan:`, `- Kurir:`, optional `- Batas Pickup:` and `- Produk:` lines, and zero buyer phone numbers or street addresses
- AND HTTP `200` updates `healthStatus.whatsapp` to `status: "healthy"` with `lastSuccessAtMs` populated and `lastErrorMessage: null` without overwriting `healthStatus.telegram`.

#### Scenario: [WA-02] Omit Authorization header when WhatsApp Gateway Basic Auth credentials are empty and normalize base, subpath, trailing-slash, or full endpoint URLs
- GIVEN **WhatsApp Group** is configured with empty `whatsappUsername: ""` and `whatsappPassword: ""`, `whatsappTargetPhone: "628123456789"`, and `whatsappGatewayUrl` set to any of `"https://gateway.example.com/api///"`, `"https://gateway.example.com/api/send/message/"`, or local dev `"http://localhost:3000"` / `"http://127.0.0.1:8080/api/send/message"` with host permission granted for the corresponding port-stripped origin
- WHEN `normalizeWhatsAppGatewayEndpoint` and `sendWhatsAppMessage` construct and send the HTTP request
- THEN the remote variants normalize to `POST https://gateway.example.com/api/send/message` and the local variants normalize to `POST http://localhost:3000/send/message` and `POST http://127.0.0.1:8080/api/send/message` (stripping trailing slashes, preserving subpaths, and never duplicating `/send/message`)
- AND the outbound request includes `Content-Type: application/json` and omits the `Authorization` header completely.

#### Scenario: [WA-03] Retry transient WhatsApp Gateway network and HTTP 5xx failures up to 3 attempts via `chrome.alarms` across Service Worker restarts
- GIVEN a **WhatsApp Group** delivery for an **Instant Order** or **Same Day Order** **Alert Batch** fails with a network `TypeError` (offline) on attempt 1 and HTTP `503` on attempt 2
- WHEN `whatsapp-client.ts` classifies each failure and `whatsapp-dispatcher.ts` handles the persisted job and subsequent `whatsapp-retry:<jobId>` alarms after a Service Worker restart
- THEN `whatsapp-dispatcher.ts` persists the pending job in `chrome.storage.local` (`pendingWhatsAppJobs`), sets `healthStatus.whatsapp.status` to `"retrying"`, and schedules exponential backoff alarms via `chrome.alarms` for attempts 2 and 3
- AND if attempt 3 also fails, retries stop permanently at 3 attempts, the job is removed from `pendingWhatsAppJobs`, and `healthStatus.whatsapp` plus the diagnostic log record a redacted delivery-exhausted error without aborting Desktop, Audio, or Telegram alerts.

#### Scenario: [EDGE-WA-01] Honor HTTP 429 `Retry-After` seconds or HTTP-date header and JSON `retry_after` hint, and fall back safely on non-JSON 5xx bodies
- GIVEN the **WhatsApp Gateway** responds on attempt 1 with HTTP `429` including response header `Retry-After: 25` (integer seconds), an RFC HTTP-date header (`Retry-After: <now + 25s in GMT>`), or JSON body `{ "retry_after": 25 }`, OR responds with an HTML HTTP `502` error page or HTTP `429` missing/unparseable `Retry-After`
- WHEN `classifyWhatsAppFailure` computes the retry classification and delay
- THEN when valid seconds, HTTP-date, or JSON `retry_after` is present, attempt 2 is scheduled for at least `25` seconds (`25,000` ms) while respecting the 3-attempt cap and a safe upper bound
- AND when the response body is non-JSON HTML or `Retry-After` is absent/unparseable, `sendWhatsAppMessage` avoids JSON parse crashes and falls back to bounded exponential backoff up to 3 total attempts.

#### Scenario: [EDGE-WA-02] Deduplicate concurrent retry alarm executions and cancel pending retries if WhatsApp is disabled or credentials are cleared
- GIVEN a pending retry job `whatsapp-retry:wa-1` is stored in `pendingWhatsAppJobs`
- WHEN two concurrent `handleAlarm("whatsapp-retry:wa-1")` calls overlap for the same alarm, OR the seller disables `whatsappEnabled: false` (or clears `whatsappGatewayUrl`/`whatsappTargetPhone`) before the alarm fires
- THEN the concurrent duplicate `handleAlarm` invocation is ignored so the same attempt is never double-sent
- AND disabling WhatsApp or clearing credentials cancels the pending job from `pendingWhatsAppJobs`, clears the alarm, and performs zero outbound network requests.

#### Scenario: [EDGE-WA-03] Fail fast if host permission is revoked while a retry alarm is pending, prune corrupted pending jobs, and serialize concurrent storage mutations
- GIVEN `pendingWhatsAppJobs` contains a valid pending retry job `whatsapp-retry:wa-2` alongside a corrupted storage entry, and either Chrome host permission for the gateway origin is revoked before `handleAlarm("whatsapp-retry:wa-2")` fires OR two distinct deliveries/retries complete concurrently
- WHEN `whatsapp-dispatcher.ts` executes `handleAlarm` or concurrent `dispatchPlan` calls
- THEN corrupted entries are safely ignored and pruned via `PendingWhatsAppJobSchema`, revoked host permission during retry cancels and removes `wa-2` from `pendingWhatsAppJobs` with zero `fetch` calls and sets `healthStatus.whatsapp.status` to `"error"` with re-authorization guidance
- AND concurrent storage read-modify-write transitions are serialized so overlapping deliveries and retries never overwrite each other's pending jobs or `healthStatus.whatsapp` updates.

#### Scenario: [ERR-WA-01] Fail fast without retrying on HTTP 400, 401, 403, or 404 and redact Basic Auth secrets everywhere
- GIVEN the **WhatsApp Gateway** responds with HTTP `401` (`Unauthorized`), HTTP `400` (`Invalid JID`), HTTP `403` (`Forbidden`), or HTTP `404` (`Not Found`), and the raw error string or echoed headers contain `"secret-pass-123"`, `"admin:secret-pass-123"`, `"https://admin:secret-pass-123@gateway.example.com"`, or `"Authorization: Basic YWRtaW46c2VjcmV0LXBhc3MtMTIz"`
- WHEN `classifyWhatsAppFailure` and `whatsapp-dispatcher.ts` handle the failure
- THEN zero retry alarms are scheduled and zero entries remain in `pendingWhatsAppJobs` (immediate fail-fast)
- AND `healthStatus.whatsapp` (`status: "error"`), the diagnostic log, and any returned UI response record actionable guidance (e.g., verify **WhatsApp Gateway** credentials, endpoint URL, or target `phone`) with every occurrence of `"secret-pass-123"`, `"admin:secret-pass-123"`, embedded URL credentials, the base64 credential string, and `Authorization` header values replaced by `[REDACTED]`.

#### Scenario: [ERR-WA-02] Fail fast with actionable guidance when Chrome host permission for the WhatsApp Gateway origin is missing or revoked
- GIVEN **WhatsApp Group** is enabled with `whatsappGatewayUrl: "https://gateway.example.com"` and `whatsappTargetPhone: "120363000000000000@g.us"`, but Chrome host permission for `https://gateway.example.com/*` was revoked or never granted
- WHEN `whatsapp-dispatcher.ts` executes pre-flight permission verification before calling `fetch`
- THEN zero network `fetch` calls are made and zero retry alarms are scheduled (immediate fail-fast)
- AND `healthStatus.whatsapp` transitions to `status: "error"` with an actionable message instructing the seller to re-save or re-authorize the **WhatsApp Gateway** origin in Options, while Desktop, Audio, and Telegram channels continue unaffected.

#### Scenario: [ERR-WA-03] Roll back pending retry state cleanly if `chrome.alarms` scheduling rejects
- GIVEN attempt 1 to the **WhatsApp Gateway** fails with a retryable HTTP `503`, and `alarms.scheduleInMs` rejects with an extension runtime error
- WHEN `whatsapp-dispatcher.ts` catches the alarm scheduling failure
- THEN it removes the orphaned job from `pendingWhatsAppJobs`, sets `healthStatus.whatsapp.status` to `"error"`, records a secret-redacted diagnostic error, and returns `{ outcome: "failed-permanent" }` without throwing an unhandled rejection.

#### Scenario: [ERR-WA-04] Isolate WhatsApp delivery failures from Desktop Notification, Audio Alert, and Telegram DM in the event pipeline
- GIVEN Desktop Notification, Audio Alert, Telegram DM, and **WhatsApp Group** are all enabled, and `whatsapp-dispatcher.ts` throws or fails permanently when an **Instant Order** arrives
- WHEN `event-pipeline.ts` dispatches alerts via `Promise.allSettled`
- THEN Desktop Notification, Audio Alert, and Telegram DM all complete normally with zero delay or abort
- AND the WhatsApp failure is recorded independently in the diagnostic log with all secrets redacted.
