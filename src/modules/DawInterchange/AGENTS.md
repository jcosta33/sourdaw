# DawInterchange module — Agent Guidelines

Import and export interchange translation between Sourdaw internal project state and the open standard `.dawproject` format (native Sourdaw file persistence belongs to Project and CrdtDocument).

## Public Contract Surface

Public surface: `useCases/index.ts`.

## Key Subsystems

- **XML Serialization & Parsing**: Strict parsing and emission of DAWproject XML schemas (`project.xml`, `metadata.xml`) via `parseProjectXml.ts`, `serializeProjectXml.ts`, `parseMetadataXml.ts`, `serializeMetadataXml.ts`.
- **Zip Container Bundling**: `buildDawProjectZip.ts` and `readDawProjectZip.ts` pack and unpack `.dawproject` zip archives containing XML manifests and embedded audio assets.
- **Asset Translation & Mapping**: `decodeDawProjectAssets.ts` and `mapToProjectData.ts` map DAWproject tracks, channels, clips, time signatures, automation curves, and audio files to Sourdaw's `ProjectData` interchange contract.
- **File Dialog Adapters**: `repositories/saveDawProjectFileDialog.ts` and `repositories/writeDawProjectFile.ts` use the Electron desktop bridge; the export handler uses browser file-picker or blob downloads outside the desktop runtime.

## Invariants & Traps

- **DAWproject Schema Conformance**: Strict adherence to Bitwig / PreSonus DAWproject XML specification for tracks, clips, automation curves, and device metadata.
- **Asset Path Normalization**: Audio references in the zip container must live under the `audio/` path and be decoded with accurate channel counts and sample rates without audio buffer loss.
- **Round-Trip Fidelity**: Project interchange translation must preserve track order, clip boundaries, tempo maps, and plugin/mixer parameters where mapped.
- **Extraction lifetime** — The repository owns each one-shot ZIP worker, its transfer, deadline, cancellation and teardown. Import authority stays in the use case and reaches both header and deferred audio extraction through a signal. Keep the caller archive intact for each phase.
- **Platform Isolation**: File system operations must switch cleanly between native desktop IPC and browser download streams without leaking Node/Electron dependencies into web builds.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

```bash
pnpm guard --profile focused -- pnpm test:run <changed-spec>
```
