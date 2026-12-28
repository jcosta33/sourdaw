# Authoring a Built-in Device (Bakery Playbook)

The built-in device set spans several implementation paths. It is defined in code, not in prose: the built-in devices are described by descriptors (most in their own `<Device>Descriptor.ts` under `src/modules/Arrangement/models/PluginDescriptors/`), and `BUILTIN_PLUGINS` in `src/modules/Arrangement/models/DeviceParameter.ts` aggregates them. Separately, `src/modules/AudioEngine/engine/wasmDeviceRegistry.ts` lists the devices with an async WASM engine. Devices with a Rust DSP engine — the bread-named modules such as Fermenter (synth), Toaster (drums), Gluten (compressor), and so on — share a repeatable anatomy across four surfaces: a TypeScript module, a Rust DSP engine, an AudioEngine node, and a panel registration. Standard built-in effects use Web Audio nodes: `BUILTIN_DEVICE_NODE_FACTORIES` in `src/modules/AudioEngine/repositories/deviceNodeFactory.ts` lists their factories. The standard built-in synth and drum-kit families are also Web Audio voices, scheduled directly rather than built through that factory. Built-in Faust effects and instruments use the registration path described below. This document is the playbook for adding a new one or changing an existing one.

Built-in Faust effects and instruments are also built-ins, and follow a different path. They register through `registerFaustDSP` in `src/modules/PluginHost/useCases/faustEngine/builtinDSP.ts`, the `registerSupersawUnison.ts` it calls, and `src/modules/Synth/useCases/proSynthInstruments.ts`; their `FAUST_EFFECT_DESCRIPTORS` and `FAUST_INSTRUMENT_DESCRIPTORS` in `src/modules/Arrangement/models/PluginDescriptors/` aggregate into `BUILTIN_PLUGINS`; and they compile and load through `@grame/faustwasm`. Adding or changing one follows that registration, descriptor, and existing engine/panel path rather than creating an empty Rust engine. The checklist in §4 applies to devices with a Rust DSP engine.

It complements:

- `TypeScript Module Architecture` — module anatomy and contract barrels
- `WASM DSP Pipeline` — how engines reach the worklet
- `crates/daw-dsp/AGENTS.md` + `src/modules/AudioEngine/AGENTS.md` — subtree rules

---

## 1. Anatomy of a device

| Surface      | Location                                                              | Responsibility                                |
| ------------ | --------------------------------------------------------------------- | --------------------------------------------- |
| TS module    | `src/modules/<Device>/`                                               | patch state, telemetry, panel UI, use cases   |
| Rust engine  | `crates/daw-dsp/src/<device>/`                                        | sample-level DSP, dual-compiled native + WASM |
| Engine node  | `src/modules/AudioEngine/engine/<Device>Node.ts`                      | wraps the WASM instance as a graph node       |
| Panel wiring | `WorkspaceShell` device panels + the device's `<Device>Descriptor.ts` | how the UI opens and what parameters exist    |

Not every device has every surface. Yeast (MIDI FX) and CvGate are TS-side only; the Tuner is the `scoring` crate; ProofChamber is its own `proof-chamber` crate; Crumbs adds a desktop-only native path (`repositories/crumbsBridge/`) beside its WASM engine. Read the sibling module's own `AGENTS.md` and its entry in `wasmDeviceRegistry.ts` before copying its shape.

## 2. TypeScript module conventions

**Store shape.** Multi-instance devices key state by `deviceId`: `createStore<Record<string, DeviceState>>`. The store is a public read contract — all writes go through the module's own use cases or `executeAppAction`.

**Telemetry split.** Meter data (~60 Hz) must not live in the patch store — rewriting the patch map at meter rate would churn persistence and undo. Follow Gluten: `glutenStore` (patch) vs `glutenMeterStore` (telemetry). Telemetry is a side channel, never truth.

**Styling.** Per-device surface styles live in `src/styles/main.css` as `<device>-faceplate`, `<device>-window` and, where the editor has tabs, `<device>-tab-active`; components come from the shared `src/components/daw/` family (Fader, RotaryKnob, LED, `Daw*` panels, DSP-curve visualizers).

**Naming.** Module PascalCase matching the bakery name; the Rust engine is the snake_case twin (`GrandBoule` ↔ `grand_boule`). Device-panel events use the generic `panel.showDevice`; per-device panel events are deprecated.

## 3. Rust engine conventions

One module per device under `crates/daw-dsp/src/`, with a `#[wasm_bindgen] <Device>Instance` struct unless the device is native-only. The audio path is **allocation-free and lock-free**, enforced by `assert_no_alloc` dev-dependency tests — they are the RT contract, and they fail if you allocate in a `process` path. Code must compile for both native and `wasm32`; gate platform-specific bits with `cfg`.

After changing an engine's WASM surface, rebuild with `pnpm wasm:dsp` (or `wasm:all`) so the worklet glue in `AudioEngine/wasm/` regenerates — never hand-edit generated glue.

## 4. Wiring checklist for a new device with a Rust DSP engine

1. TS module with store (patch/telemetry split) and use cases. Add a `handlers/` map exported via `get<Device>Handlers()` only if the device owns its own `AppAction`s (`GrandBoule` does); ordinary parameter edits go through the generic `setDeviceParameter` action.
2. If the device has a handler map, add it to `src/app/getProductionCommandHandlerMaps.ts`. `src/app/__tests__/bootstrap.spec.ts` pins which maps register and in what order; update the spec.
3. Rust engine in `crates/daw-dsp/` + `*Instance` export; add to the workspace if new.
4. Engine node in `AudioEngine/engine/` via `wasmDeviceRegistry.ts`; the engine node runs the worklet init handshake through `src/infra/audioWorklet/workletInitShared.ts`.
5. A `<Device>Descriptor.ts` in `Arrangement/models/PluginDescriptors/`, listed in `BUILTIN_PLUGINS` (`Arrangement/models/DeviceParameter.ts`), so automation and generic inspectors see it.
6. Panel view under the module's `presentations/views` barrel; route through `panel.showDevice`.
7. Surface utilities in `src/styles/main.css`.
8. Specs: one per source file in `__tests__/`, per `testing-file-layout`.

Skip a step and something degrades silently: a parameter write outside `executeAppAction` → no undo entry; no telemetry split → 60 Hz undo churn; no descriptor → invisible to automation; wrong init path → worklet never becomes ready.

## 5. Study these first

- **Gluten** — the cleanest small effect: store split, engine, node, panel.
- **Crumbs** — the desktop-native exception: a `repositories/crumbsBridge/` mirror of an engine that runs natively on desktop.
- **ProofChamber** — the separate-crate exception (reverb as `proof-chamber`, "Dutch Oven" device id).

## References

- `BUILTIN_PLUGINS` in `src/modules/Arrangement/models/DeviceParameter.ts` and the `<Device>Descriptor.ts` files in `src/modules/Arrangement/models/PluginDescriptors/` — the built-in device set
- `src/modules/AudioEngine/engine/wasmDeviceRegistry.ts` — the devices with an async WASM engine
- `docs/architecture/07-wasm-dsp-pipeline.md` — build and loading
- `docs/06-testing.md` — spec layout
