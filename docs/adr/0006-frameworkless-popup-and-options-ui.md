---
status: accepted
---

# Build Popup and Options Surfaces with Frameworkless TypeScript, HTML, and CSS

Extension popups open frequently for quick checks and toggles, while the Options page handles credential entry (Bot Token and Chat ID) that fails in a popup because switching windows to copy-paste closes the popup automatically. We will split the UI into a lightweight Popup (quick toggles, **Health Status**, test buttons) and a dedicated Options page (credentials, intervals, audio controls, regional permissions, diagnostic log), implemented with vanilla HTML, modern CSS, and strict TypeScript without a UI framework.

## Considered Options

- **React / Preact / Vue**: Rejected because the configuration and status views have low state complexity and adding a frontend framework increases bundle size, build complexity, and dependency maintenance without proportional benefit.
- **Popup-Only Configuration UI**: Rejected because Chrome auto-closes extension popups on focus loss, making copy-pasting Telegram Bot Tokens and Chat IDs frustrating and error-prone.

## Consequences

- Keeps extension popup startup fast and the `dist/` artifact small while preserving full type safety via TypeScript.
- State synchronization between Popup, Options, and the Service Worker flows cleanly through `chrome.storage.local` and typed runtime messages.
