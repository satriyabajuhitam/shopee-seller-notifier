---
status: accepted
---

# Deliver Telegram DMs Directly from the Service Worker with Local-Only Credentials

Sellers need instant mobile alerts via Telegram without deploying, securing, or paying for a backend relay server that would also process private order and customer data. The Manifest V3 Service Worker will call the Telegram Bot API (`https://api.telegram.org/bot<TOKEN>/sendMessage`) directly, storing the Bot Token and Chat ID exclusively in `chrome.storage.local` rather than `chrome.storage.sync`.

## Considered Options

- **Backend Relay Server**: Rejected due to hosting overhead, operational failure points, and exposure of private seller order data to external infrastructure.
- **`chrome.storage.sync` for Credentials**: Rejected to prevent secret Bot Tokens from automatically syncing to Google cloud profiles across unmanaged devices.

## Consequences

- Zero external server infrastructure and full local data privacy, with the trade-off that monitoring and Telegram delivery only operate while the host Chrome browser is running.
- Extension manifest requires explicit host permission for `https://api.telegram.org/*`.
