---
name: device-authoring
description: >-
    Author and change built-in devices (instruments and effects) across every layer
    they touch: descriptor, parameter law, Rust DSP, wasm package, engine node,
    worklet processor, offline render, panel. ALWAYS apply when adding a built-in
    device or changing a device's parameters, DSP, processor, descriptor, engine
    node or panel — even a single new parameter. Skip third-party plugin hosting
    (plugin-hosting), routing and transport work (web-audio-engine), and UI-only
    restyling (ui-patterns).
---

## Purpose

A built-in device is one identity spread over a descriptor, a Rust engine, an engine node, a worklet processor, an offline path and a panel. A change that reaches only some layers ships a control that looks alive and is not. The touch map and rules below cover every layer you must change.

## Touch map

| Concern                                         | Path                                                                                                                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Descriptor (one per device) and its guidance    | `src/modules/Arrangement/models/PluginDescriptors/<Device>Descriptor.ts`                                                  |
| Register the descriptor                         | add it to `BUILTIN_PLUGINS` in `src/modules/Arrangement/models/DeviceParameter.ts`                                        |
| Device type id                                  | `NATIVE_DSP_DEVICE_TYPES` and `DEVICE_TYPE_IDS` in `src/utils/nativeDspDeviceTypes.ts`                                    |
| Parameter law (range, quantise, automatable)    | `src/modules/Arrangement/models/DeviceParameterLaw.ts`                                                                    |
| Parameter write boundary                        | `src/modules/Arrangement/stores/clampDeviceParamWrite.ts`, `persistDeviceParam.ts`                                        |
| Rust DSP                                        | `crates/daw-dsp/src/<device>/` (reverb: `crates/proof-chamber`, tuner: `crates/scoring`)                                  |
| wasm package and build script                   | `scripts/wasm-artifacts.ts`; generated glue in `src/modules/AudioEngine/wasm/`                                            |
| Engine node and init handshake                  | `src/modules/AudioEngine/engine/<Device>Node.ts` via `src/infra/audioWorklet/workletInitShared.ts`                        |
| Engine parameter names, where not camelCase     | `src/modules/AudioEngine/models/<Device>*ParamNames.ts`                                                                   |
| Node registration                               | `src/modules/AudioEngine/engine/wasmDeviceRegistry.ts`                                                                    |
| Worklet processor                               | `src/modules/AudioEngine/worklets/<device>Processor.ts`                                                                   |
| Offline render                                  | `src/modules/AudioEngine/repositories/deviceStrategy/` (`nativeDspDeviceFactories.ts`, `setupDeviceStrategies.ts`)        |
| Offline project hydration                       | `OFFLINE_DEVICE_HYDRATION` in `src/app/prepareOfflineDeviceSetup.ts`                                                      |
| Panel                                           | the device module's `presentations/views` barrel, mounted by `WorkspaceShell/presentations/hooks/useActiveDevicePanel.ts` |
| Panel gate                                      | `PANELLED_DEVICE_TYPES` in `src/modules/WorkspaceShell/useCases/panels/devicePanels/showDevicePanelForType.ts`            |
| Stylesheet                                      | `<device>-faceplate`, `-window`, `-tab-active` if tabbed, in `src/styles/main.css`                                        |
| Handler map, only if the device owns AppActions | `src/app/getProductionCommandHandlerMaps.ts`                                                                              |

## State and loading

- Multi-instance device state is keyed by `deviceId`: `createStore<Record<string, DeviceState>>`.
  The patch store is a public read contract; all writes go through the module's own use cases or
  `executeAppAction`. Keep high-frequency meter data (~60 Hz) in a separate telemetry store, never
  the patch store: rewriting the patch map at meter rate churns persistence and undo (Gluten uses
  `glutenStore` and `glutenMeterStore`).
- Public WASM URLs are fetched and compiled once on the main thread through `fetchWasmModule`; the
  first request revalidates the HTTP cache while the in-memory promise still performs one request
  and compilation per runtime URL. Each acquisition holds a short-lived version lease: aborting the
  request or failing host construction releases it, while a successful handoff commits one URL per
  generated-glue bundle to the `AudioContext`. wasm-bindgen initialization is a realm singleton:
  mixing bundle versions fails explicitly, and a version change requires a fresh context. Each
  admitted `AudioWorkletNode` receives the structured-cloneable `WebAssembly.Module` in
  `processorOptions` and calls `initSync({ module: wasmModule })`; the shared handshake is
  `src/infra/audioWorklet/workletInitShared.ts`.

## Core rules

### 1. One parameter identity end to end

The descriptor parameter id, the engine parameter name, the processor translation (`PARAM_MAP` table or `camelToSnake`) and the Rust `set_param` arm must agree. A name the engine does not answer is dropped silently by its catch-all arm, yet stays automatable and persists into the project.

**Why:** every layer forwards a parameter name verbatim, so the mismatch surfaces nowhere.

**Enforced by:** `src/modules/Arrangement/models/PluginDescriptors/__tests__/descriptorEngineParamWeld.spec.ts` (reads descriptors, processor translation and Rust arms from the shipped files), `src/modules/AudioEngine/repositories/deviceStrategy/__tests__/nativeDspDeviceTypeWeld.spec.ts` for device types. Fill the device's row in the weld's `PARAM_NAME_TRANSLATIONS` (keyed by device type; the compiler demands the row): the processor's translation and, where the engine names differ, its `*ParamNames.ts` table.

### 2. Every exposed control does something

Never ship a label, knob or automatable parameter without its DSP. If the DSP is missing, write it; do not drop the control, fake it, or approximate it.

**Why:** a dead control consumes an automation lane and survives save and reload.

**Enforced by:** rule 1's weld checks wiring only; does not verify audible DSP behavior.

### 3. Parameter writes go through the law and the action path

A write is clamped and quantised by the descriptor's declared law (`clampDeviceParameterValue`, `quantiseDeviceParameterValue`, `isDeviceParameterAutomatable` in `DeviceParameterLaw.ts`), reaches the project through `clampDeviceParamWrite` and `persistDeviceParam`, and mutating actions go through `executeAppAction`. Device bridges that need the synchronous scalar persistence seam receive the Arrangement `persistBridgedDeviceParameter` operation through a caller-owned port filled by the composition root. This operation does not create history or send an engine update. Never write the store or the document directly.

**Why:** the law is the only place a declared range or automatable flag has effect; a side door bypasses both and undo.

**Enforced by:** `src/modules/Arrangement/stores/__tests__/deviceWriteBoundaryClosure.spec.ts` catches a new write sink (a per-file census; a new sink moves a count, restate the row with its provenance); does not verify clamping or quantising on an existing write path.

### 4. Processors stay real-time safe and isolated

No allocation, locks or blocking on the audio thread. A processor imports nothing from `useCases`, `repositories`, `stores`, `services`, `engine`, `workers`, `presentations`, `src/helpers/` or the desktop bridge. Wasm is instantiated through the structured-cloned module the engine node hands over; the processor compiles nothing.

**Why:** a missed deadline is an audible dropout, and worklet scope has no app runtime.

**Enforced by:** dependency-cruiser `worklets-no-module-runtime-imports` and `worklets-no-app-helper-or-desktop-ipc` (`.dependency-cruiser.cjs`, match `src/modules/<M>/worklets/**` only); `crates/daw-dsp/tests/device_process_rt.rs` for the Rust render path, which guards only the devices it lists: add the new device there, driven into a configured, audible state (see `crates/daw-dsp/AGENTS.md`); does not detect TypeScript heap allocation.

### 5. Live and offline agree

Every catalog device needs an offline render path, built from project truth rather than live node state. A change to DSP, defaults or parameter translation changes both paths or neither.

**Why:** an export that sounds different from playback is a defect in the product's central promise.

**Enforced by:** `src/modules/AudioEngine/repositories/deviceStrategy/__tests__/offlineDeviceCoverage.spec.ts` (every catalog id has a strategy) and `src/modules/AudioEngine/repositories/deviceStrategy/__tests__/nativeDspDeviceTypeWeld.spec.ts`; does not verify numeric live-vs-offline parity for a new device until it has a parity spec.

### 6. The panel proves it reaches the engine

A panel control must write to the object that renders audio, not to a mirror of it.

**Why:** a panel can pass its own tests and move nothing.

**Enforced by:** `src/modules/AudioEngine/engine/__tests__/panelReachesTheEngine.spec.tsx`, for the device types in its `COVERED_DEVICE_TYPES` only. A new panelled device joins that list, or records in `NOT_COVERED_DEVICE_TYPES` why the spec cannot drive it; does not cover device types listed in `NOT_COVERED_DEVICE_TYPES`. A device missing from `PANELLED_DEVICE_TYPES` never opens its panel.

### 7. Generated and pinned artifacts move with the change

Settle these in the lane before publishing, per [delivery-orchestration "Before publishing"](../delivery-orchestration/SKILL.md):

- **wasm:** any non-test edit in a package's Rust dependency closure, a comment included, puts that package in scope for the required PR rebuild-and-compare freshness gate. The canonical artifacts are the Ubuntu-hosted build: the Hosted WASM artifacts workflow builds all four declared packages (`wasm:dsp`, `wasm:proof-chamber`, `wasm:scoring`, `wasm:decoder` from `scripts/wasm-artifacts.ts`), and the required freshness job rebuilds on Ubuntu. A local macOS rebuild alone cannot prove byte freshness or replace canonical Ubuntu outputs when it differs. After adopting the canonical outputs, run `pnpm wasm:manifest`, stage and commit; PR CI verifies the committed surface. Never hand-edit `src/modules/AudioEngine/wasm/`.
- **Descriptor or guidance text:** changes the device's `descriptor-v1:` fingerprint pinned in `BASELINE_DESCRIPTOR_VERSION_PINS` in `src/modules/Arrangement/useCases/__tests__/getDeviceContractVersionForCommand.spec.ts`. Guidance must fit the per-page receipt budget in `src/modules/AiRuntime/useCases/__tests__/deviceManifestPaging.spec.ts`: cut wording, never the budget.
- **Release tracked set:** a committed edit under `crates/daw-dsp/src/grand_boule` or to ADR 0036 needs `pnpm release:restamp:tracked-set`, which rewrites `release/open-source-inventory.json`. Files in the other `GRAND_BOULE_RELEASE_REGISTRY` boundaries (the release-inventory checker under `scripts/release-inventory/` and its `scripts/checkReleaseInventory.ts` facade) need no inventory edit: they record only `tracked-set:<label>`, which moves when a boundary is added, removed, or renamed.
- **Handler map:** a new map is registered in `src/app/bootstrap.ts` and assembled in `src/app/getProductionCommandHandlerMaps.ts`; `src/app/__tests__/bootstrap.spec.ts` pins the registration order, so update it. A device without AppActions of its own gets no map.

**Why:** each is a pin on content, not on the changed paths, so "I touched nothing pinned" is not evidence.

**Enforced by:** PR CI (wasm freshness, release inventory, the specs above). PR CI runs the affected specs; leave broad suites to CI.

## References

- [src/modules/AudioEngine/AGENTS.md](../../../src/modules/AudioEngine/AGENTS.md), [src/modules/Arrangement/AGENTS.md](../../../src/modules/Arrangement/AGENTS.md), [crates/daw-dsp/AGENTS.md](../../../crates/daw-dsp/AGENTS.md)
- Related skills: `web-audio-engine`, `plugin-hosting`, `ui-patterns`, `testing-file-layout`
