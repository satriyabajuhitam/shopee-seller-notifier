---
status: accepted
---

# Use Manifest V3 Offscreen Document for Reliable Audio Alert Playback

Manifest V3 Service Workers have no DOM or Web Audio API, while playing `<audio>` from Shopee Seller Center content scripts is unreliable due to Chrome's autoplay restrictions and background-tab throttling. We will play built-in audio alerts for Instant Orders and Incoming Chats through a dedicated `chrome.offscreen` document created with reason `AUDIO_PLAYBACK`, supporting per-event volume and repeat count.

## Considered Options

- **Content Script Audio Playback**: Rejected because un-interacted or backgrounded tabs are frequently blocked by browser autoplay policies and fail when no audio-capable tab is active.
- **OS Default Notification Sound Only**: Rejected because sellers need distinct, unmistakable, repeatable audio cues separating urgent Instant Orders from routine Incoming Chats.

## Consequences

- Requires the `offscreen` permission in `manifest.json` and lifecycle management in the Service Worker to create or reuse the offscreen document on demand.
- MVP ships with two bundled built-in sound assets (one per event type) rather than arbitrary user-uploaded audio files.
