# MixerConsole module — Agent Guidelines

Owns presentation components, layout views, and interaction hooks for the multi-track mixing console UI (`MixerPanel`); does not own track/device domain state (Arrangement), audio summing or DSP routing (AudioEngine), or peak/RMS meter data generation (Metering).

## Public Contract Surface

Public surface: `presentations/views/index.ts` only. This is a pure presentation module: it exports no stores, use cases, events or handlers and dispatches actions via the Command bus.

## Key Subsystems

- **Mixer Panel Container:** `MixerPanel` mounts into the Workspace AppShell, coordinating track channel strips, scrolling, and master bus layouts.
- **Dock Actions:** `MixerDockActions` mounts in the dock's tab row while the Mixer tab is active: the solo count with Clear, and the mixer menu (strip sections and width, VCA, snapshots, Mix Health).
- **Channel Strip Components:** `ExpandedChannelStrip`, `MasterChannelStrip`, `IOSection`, `DeviceChainSection`, `MidiFxSection`, `SendsSection`, `MixerLevelReadout`, `MixerPopupMenu`.
- **Interaction Hooks:** `useChannelStripActions` (dispatches fader, pan, mute, solo gestures to Command handlers), `useTracks` (reads reactive trackStore and effective audibility), `useWorkspaceState`.
- **Mix Health Diagnostics:** `MixHealthDialog` computes headroom, clipping warnings, and bus hierarchy integrity.

## Invariants & Traps

- **Strict Presentation Isolation:** Never mutate `trackStore` directly from mixer UI components; all user actions must dispatch through Command actions.
- **Meter Decoupling:** Level meters consume animation-frame streams from `Metering`, never querying AudioWorklets or blocking the main thread.
- **Master Bus Rules:** The master channel strip enforces dedicated master routing without sends or hardware input selectors.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

```bash
pnpm guard --profile focused -- pnpm test:run <changed-spec>
```
