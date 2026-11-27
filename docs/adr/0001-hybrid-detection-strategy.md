---
status: accepted
---

# Use Hybrid Passive Network Intercept, Controlled Tab Refresh, and DOM Fallback for Detection

Detecting Instant Orders and Same Day Orders inside Shopee Seller Center requires reading structured shipping-service and order-status metadata without tripping Shopee's anti-fraud request signing or breaking on obfuscated CSS class updates. We will passively intercept the page's own authenticated `XMLHttpRequest` (`XHR`) responses from a lightweight `MAIN`-world content script bridged to an `ISOLATED`-world script (intentionally leaving `window.fetch` unwrapped so Chromium never attributes adblocked or reload-aborted page `fetch()` rejections to the extension), combine it with `chrome.alarms`-driven controlled refreshes on the Orders tab (protected with `autoDiscardable: false`), and maintain a lightweight DOM fallback if API response shapes shift.

## Considered Options

- **Pure Tab Auto-Refresh + DOM Scraping**: Rejected because Shopee Seller Center DOM structures and class names change frequently, depend on manual UI filter state, and lack reliable structured order/courier identifiers.
- **Direct API Polling from Service Worker**: Rejected because Shopee Seller Center endpoints enforce dynamic session cookies and anti-fraud signing headers that break or trigger blocks on synthetic background requests.

## Consequences

- Requires a strict message-validation boundary between `MAIN`-world page scripts and the `ISOLATED`-world extension context (all intercepted payloads must be treated as untrusted input).
- Monitoring depends on at least one authenticated Shopee Seller Center browser tab remaining open, with central coordination in the Service Worker to deduplicate across multiple open tabs.
