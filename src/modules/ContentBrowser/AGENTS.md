# ContentBrowser module — Agent Guidelines

Workspace sidebar presentation container and navigation tabs (Project, Instruments, Effects, Samples, Online Samples, Macros), sidebar favorites persistence, and content auditioning (sample database indexing belongs to SampleLibrary; audio synthesis and hosting belong to PluginHost / AudioEngine).

## Public Contract Surface

Public surface: `presentations/views/index.ts`, `useCases/index.ts`. `placeLibrarySample` there is the one routine that places a browser sample as a clip. It lives here because it composes SampleLibrary and Collaboration, which core-domain Arrangement may not depend on; the timeline drop and the sidebar add both call it.

## Key Subsystems

- **Sidebar Shell**: Multi-tab rail navigation container (`presentations/views/Sidebar.tsx`, shared `DawTabStrip` from `#/components/daw` for its main and Library tab rows, `RailBackBar`).
- **Browser Tabs**: Specialized tab views in `presentations/views/Sidebar/` (`ProjectTab`, `InstrumentsTab`, `EffectsTab`, `SamplesTab`, `OnlineSampleBrowser`, `MacrosPanel`).
- **Sidebar Components**: `presentations/components/Sidebar/` (`ChoiceCard`, `PresetItem`, `InstrumentCard`, `PreviewButton`, `SearchSummary`, `SectionHeader`, `EmptyState`).
- **Favorites Persistence**: Local storage persistence for favorited instruments, effects, and samples (`useCases/sidebar-favorites/`, `repositories/sidebar-favorites/`).
- **Audio Preview Hook**: `presentations/hooks/usePreviewAudio.ts` connects browser items to `AudioEngine` for sound auditioning prior to track insertion.

## Invariants & Traps

- **UI Presentation Boundary**: Purely presentational and transactional; never generates DSP audio or runs direct disk indexing.
- **Preset Loading Flow**: Loading presets routes through `executePresetLoad`, dispatching appropriate track creation and plugin state hydration actions.
- **Safe Preview Teardown**: Audio previews triggered via `usePreviewAudio` must cleanly release audio buffer resources on tab switches or component unmount.
- **Pending Sample Placement Residency**: `placeLibrarySample` retains a scoped cache residency hold before decoding a library file (`decodeAudioFile(file, hold)`) and holds the candidate buffer id across cached and factory restoration, asset staging, and commit admission so competing cache writes cannot evict unreferenced PCM before clip ownership transfers. Every terminal failure or stale-authority path must release both the residency hold and any staged asset lease, and discard only an unreplaced decoded buffer.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

```bash
pnpm guard --profile focused -- pnpm test:run <changed-spec>
```
