# src/infra — Agent Guidelines

Cross-cutting technical infrastructure: audio latency-profile preferences, AudioWorklet module loaders, DI container, typed event bus, structured logging, dialog service, and store utilities.

## Domain Ownership

- Owns the stored audio latency-profile preference (`audioContext/`), read by the single live `AudioContext` `src/modules/AudioEngine/repositories/createWebAudioEngine.ts` constructs.
- Owns WASM and AudioWorklet processor module loading pipelines (`audioWorklet/`).
- Owns core Dependency Injection container (`di/diContainer.ts`).
- Owns base typed event bus primitive (`events/EventBus.ts`).
- Owns structured logging, error classification, and telemetry formatting (`logger/`, `errors/`).
- Owns desktop dialog dispatch abstractions (`dialogService/`).
- Owns the Keyboard Map API read (`keyboardLayout/`): the active layout's unmodified character per physical key, shared by every shortcut reader.

## Architectural Invariants (Hard)

- **Strict Layer Isolation (deps error)**: `src/infra/` MUST NEVER import from `src/modules/*` or `src/app/`. Infra provides domain-agnostic technical primitives only.
- **AudioContext Singleton**: The browser WebAudio graph MUST share the single `AudioContext` constructed by `src/modules/AudioEngine/repositories/createWebAudioEngine.ts`—never instantiate ad-hoc `new AudioContext()` in modules or components.
- **Pure Infrastructure**: Code here contains no DAW business logic, track structures, or CRDT document schemas.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

```bash
pnpm guard --profile focused -- pnpm test:run <changed-spec>
```
