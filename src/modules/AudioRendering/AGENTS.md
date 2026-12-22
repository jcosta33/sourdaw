# AudioRendering module — Agent Guidelines

Audio encoding and export pipeline: encodes master/stem audio buffers into target formats (WAV, MP3, FLAC, Vorbis, Opus), enforces loudness/true peak standards, and writes native export files.

## Domain Ownership

Owns audio export encoding (WAV, MP3, FLAC, Vorbis, Opus), export normalization (LUFS / true peak conformance, dithering, bit-depth conversion), project section render artifacts, and native file export I/O. Does not own offline DSP graph rendering (AudioEngine) or project timeline models (Arrangement).

## Public Contract Surface

Public surface: `useCases/index.ts`, `stores/index.ts`, `presentations/views/index.ts`. `events/index.ts` exports only the section render job snapshot other modules read.

## Key Subsystems

- **`repositories/audioEncoders/`**: Pure JS/WASM encoder pipelines (`wavEncoder.ts`, `mp3Encoder.ts`, `flacEncoder.ts`), dithering and PCM conversion (`convertFloatChannelsToPcm.ts`, `resolveNormalizationGain.ts`). BS.1770 loudness and true-peak metering is imported from `src/utils/audioMetering/`.
- **`repositories/audioExport/`**: Native filesystem bridge export writers (`writeNativeAudioMixdownFile.ts`, `writeNativeAudioStemFile.ts`, `selectNativeAudioExportFile.ts`, `selectNativeAudioExportDirectory.ts`).
- **`presentations/views/`**: `ExportDialog.tsx` UI for configuring format, sample rate, bit depth, normalization, and stem selection.
- **`models/`**: `AgentSectionRenderArtifact.ts`, `AgentSectionRenderRetentionPolicy.ts`.

## Invariants & Traps

- **Loudness and true peak conformance**: Normalization (EBU R128 / ITU-R BS.1770-4) applies dual-stage K-weighting filtering (high-pass and high-shelf) and oversampled true peak calculation before applying normalization gain.
- **Dither on bit-depth reduction**: Downsampling from 32-bit float to 24-bit or 16-bit PCM must apply triangular probability density function (TPDF) dither to prevent quantization distortion.
- **Float keeps overs, everything else is scaled**: a 32-bit float WAV exported without normalisation stores every finite sample as rendered. Every integer and lossy format, and any normalised export, is scaled down to full scale by the one gain rule in `createPcmBlockReader.ts`, which `streamExport` lists per file for un-normalised exports. Bit depth alone does not decide: Ogg and Opus read float PCM and must still be scaled.
- **Stems keep their balance**: every scaled, un-normalised file of one stem export, across targets, rates and formats, is turned down by the same gain, answering to the highest peak any stem has at a rate and layout written (`ExportAudioSource.setPeak`). A source that carries it is not measured again as its files are written. The peak is only known once every stem has rendered, so `createStemSet` holds each stem as float PCM in OPFS (`openStemSpool`) and writes the set afterwards, one stem in memory at a time. A Web Lock marks an export's spool as live, so the sweep that clears a crashed run never touches another tab's. Without temporary space the export fails; it never falls back to a gain per file. A plan with only 32-bit float WAV, or only normalised targets, holds nothing. Loudness-normalised stems are not covered: each is still conformed to its target on its own.
- **MP3 is gapless**: the Info frame (`createMp3InfoFrame.ts`) is written before the audio, predicting its frame and byte counts and the encoder padding, so an encoder setting that changes those must change the prediction; a mismatch fails the export.
- **Chunked non-blocking encoding**: Encoding large multi-channel audio buffers into MP3 or FLAC can saturate the main thread; long exports must process in incremental chunks or worker contexts.
- **Desktop vs browser file delivery**: Desktop environment writes files directly to the filesystem via `desktopBridge`; web browser builds acquire one transactional Save File picker writable before rendering.
- **A measurement render covers every window it is read over**: `renderAgentMeasurementWindows` and `renderAgentPreviewMeasurementWindows` render each target once per document over the span of the windows they are given and cut each window out of that render (`cutAgentMeasurementWindow`) by the offline renderer's own frame law — every render starts at beat 0 and adds no tail, so the frames a range keeps are the same frames inside a render of a wider range ending later — read through the tempo map of the document that rendered, into a buffer of its own, so a reduction starts on the window's first sample exactly as on a render of that range alone. The preview form captures every workspace it is handed synchronously and releases each before the first render, and refuses each document on its own terms.
- **A measurement renderer reports the renders it starts and retains nothing**: the measurement renderers call `onRenderStart` as each target's render begins, so a caller counts the renders that ran rather than the renders it planned, and they hand back buffers without touching the artifact store. The caller retains them with `retainAgentMeasurementRenders` once it has reported, so a measurement that stops first leaves the store as it found it. The master mixdown stops on the render's own `abortSignal`, not on `cancelExport`.
- **A measurement's mixdown yields to a musician's export**: the mixdown renders with `lockHolder: 'agent-measurement'`, so an export a musician starts meanwhile stops it instead of failing. That stop surfaces as the typed `render-busy` refusal (the target's, not `cancelled`, unless the measurement's own signal stopped it first), after which the caller retains nothing, as for any measurement that stops. A measurement never stops a musician's export; it refuses `render-busy` before rendering.
- **A section render yields to a musician's export like a measurement does**: each section renders with `lockHolder: 'agent-section-render'`, so an export a musician starts meanwhile stops it and completes. The stop surfaces as a `failed` receipt with `failureKind: 'render-busy'`, which a refusal by another holder produces too. It retains nothing for that section, and the batch stops there instead of rendering the remaining sections once the export frees the lock. The batch ends in the retryable `render-incomplete` follow-up that `retryAgentProjectSectionRenders` already reconciles, its reason carrying the busy message. The project is untouched beyond what the committed action already did.
- **A preview measurement holds no preview across a render**: `renderAgentPreviewMeasurementScope` takes every store read both renders need — targets, range seconds and the preview's whole render source — synchronously, the preview's through its workspace `scope`, and releases the workspace before the first render starts. The preview renders a detached copy, so it cannot write the live document or stores and no preview is active across an await. Both renders are bound to the workspace's base revision: once the live project leaves it, the comparison refuses as a whole and retains nothing.
- **A preview measurement never measures a document it did not render**: its delta becomes evidence a person approves against, so a preview device the render cannot carry from the preview's own data refuses the comparison with a typed reason naming the device — `unprojectable-device-state` for a Yeast rack the preview stores differently from the live rack the render reads, or for the devices whose ownership of a legacy single-rack slot the preview moves by putting another Yeast device first, `unrenderable-preview-device` for a hosted plugin the proposal created that no loaded instance backs. Neither degrades to a warning.
- **Render artifact stores are read-only outside the module**: `agentSectionRenderArtifactStore` and `agentMeasurementArtifactStore` are exported for reading. Other modules write and clear section render artifacts only through this module's use cases (`getAgentSectionRenderArtifacts`, `clearAgentSectionRenderArtifacts`), never through a store mutator.

## Verification

PR CI owns broader unit and crate suites. Locally run only the exact changed spec or filtered Rust test.

- **Focused unit tests**: `pnpm guard --profile focused -- pnpm test:run <changed-spec>`
- PR CI checks module boundaries; inspect that result after cross-module changes.
