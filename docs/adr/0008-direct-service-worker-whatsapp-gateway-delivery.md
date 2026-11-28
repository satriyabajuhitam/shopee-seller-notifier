---
status: accepted
---

# Deliver WhatsApp Group Alerts Directly from the Service Worker via Configurable WhatsApp Gateway

Sellers operating with fulfillment teams need real-time order and session alerts delivered directly into a shared WhatsApp Group without introducing an extension-hosted relay backend or hardcoding private gateway domains and credentials into the repository. Extending ADR-0002's local-first delivery model, the Manifest V3 Service Worker will call a user-configured **WhatsApp Gateway** endpoint (`POST <baseUrl>/send/message` with JSON payload `{ "phone", "message" }` and optional HTTP Basic Auth when username and password are supplied) directly over HTTPS for remote hosts (with localhost permitted only for local development), storing the gateway URL, Basic Auth credentials, and target Group/Phone ID exclusively in `chrome.storage.local` and requesting per-origin network access dynamically via `optional_host_permissions`.

## Considered Options

- **Hardcoded Gateway Origin in Static `host_permissions`**: Rejected because baking a single gateway domain into `manifest.json` locks the extension to one host and requires rebuilding/republishing whenever the seller migrates gateway domains.
- **Meta WhatsApp Business Cloud API**: Rejected because the official Cloud API cannot send messages directly to arbitrary WhatsApp Groups and adds business verification and per-message billing overhead.
- **Extension-Hosted Backend Relay**: Rejected for the same privacy and operational reasons documented in ADR-0002—order metadata and credentials must stay under the seller's direct control.

## Consequences

- Zero hardcoded secrets or fixed gateway domains in source control; Basic Auth credentials remain local-only (`chrome.storage.local`) and must be redacted from all diagnostic logs and **Health Status** summaries.
- `manifest.json` requires `optional_host_permissions` for user-supplied gateway origins so Chrome prompts for host access strictly on explicit user action in Options rather than requesting broad permissions at install time.
- WhatsApp delivery operates independently of Telegram DM as a 4th **Alert Channel** and only runs while the host Chrome browser is running.
