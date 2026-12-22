# Collaboration module — Agent Guidelines

Real-time P2P and LAN collaboration sessions over Automerge CRDTs, owning network transport, session lifecycles, peer presence, and binary asset streaming (document model, projections, and branches belong to CrdtDocument).

## Public Contract Surface

Public surface: `useCases/index.ts`, `stores/index.ts`, `presentations/views/index.ts`. `ports/index.ts` carries the registered-port fills, for the composition root only (ADR 0075).

## Key Subsystems

- **Serverless WebRTC (browser)**: Manual offer/answer exchange with QR-code invites via `repositories/peerConnection.ts` (raw `RTCPeerConnection`), `useCases/collaboration/generateInvite.ts` / `acceptAnswer.ts`. No signaling server required; `qrcode` dependency belongs here.
- **WebSocket Relay (optional signaling)**: Standalone package at repo-root `server/` (`sourdaw-collab-server`, `ws`-based, port 8787). Wire protocol lives in server package.
- **Native LAN**: Handled by `daw-collab` crate — Automerge `DocumentStore`, `.sdaw` binary bundles (magic `SDAW`), mDNS discovery (`_sourdaw._tcp.local.`), exposed via `collab_*` native IPC commands.
- **Asset Streaming & Sync Framing**: `models/SyncChannelFraming.ts` and `useCases/assetTransfer.ts` chunk and multiplex binary sample payloads alongside Automerge sync messages over `RTCDataChannel`.

## Invariants & Traps

- **Trust Model (Bearer Write Access)**: An invite string is an unconditional write bearer credential. Any peer completing the handshake with a copy of the shared project edits it without restriction, and those changes merge directly. No roles, viewer modes, or per-peer permission checks exist (ADR 0016 ruling 4).
- **A Join Keeps Both Projects**: a joiner sends nothing of its open project before go-live. It receives the host's root into a separate holding document (`useCases/collaboration/receiveHostProject.ts`) and installs only the transport until then. Roots are "related" when they have equal first changes and the same project ID; a related root is merged, and any other host project is opened in place of the joiner's. The host refuses a root delivery from anyone else before storing it, and disconnects that peer (`useCases/automergeSync.ts`). A delivery whose changes still wait for a dependency is held beside that peer's sync state, never in the live document, because the peer will not send those changes again (`useCases/peerSyncChannel.ts`).
- **Host-Authoritative Branch Metadata**: `__branches__` is a structural single-writer document enforced in `buildAutomergeSyncHooks` (`useCases/collaboration/sessionManagement.ts`).
- **Automerge WASM Build**: The app build's main-thread code receives Automerge's slim entry, initialised from the emitted `.wasm` by URL, through `src/infra/automerge/automergeStreamingEntry.ts`; `vite.config.ts` owns that redirect. IIFE build workers, the dev server, and Vitest keep the base64 entry: IIFE cannot hold top-level await, dev serves one module URL to the page and to module workers whose messages Chromium drops while a top-level await delays `onmessage`, and Node cannot fetch the URL; `fullfat_bundler.js` is unusable under Rolldown.
- **DataChannel Framing Limits**: Payloads must respect chunk limits in `models/SyncChannelConstants.ts` to prevent RTCDataChannel buffer overflow or silent packet drop.
- **Storage Pressure**: Sessions tear down cleanly and flush pending doc states if client storage quotas are exceeded.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

```bash
pnpm guard --profile focused -- pnpm test:run <changed-spec>
```
