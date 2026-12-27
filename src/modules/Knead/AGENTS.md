# Knead module — Agent Guidelines

Audio clip pitch analysis, graphical pitch editing (pitch contours, note blobs, drift/vibrato correction), and pitch commit flow; does not own arrangement timeline clip positioning or track audio playback (Arrangement/AudioEngine).

## Public Contract Surface

Public surface: `useCases/index.ts`, `stores/index.ts`.

## Key Subsystems

- **Pitch Detection DSP** (`useCases/dspAnalysis.ts`): Pitch detection analyzing raw audio buffers into pitch contours and note segmentation blobs.
- **Commit Flow** (`useCases/pitch/commitPitchEdit.ts`, `handlers/pitch/`): Bounces pitch-edited audio clips to new audio assets and updates track clip references.
- **State Hydration** (`useCases/hydrateKneadFromTrackStore.ts`): Synchronizes pitch edit data between track state and local editing stores.

## Invariants & Traps

- `commitPitchEdit` renders through AudioEngine and asks Arrangement to swap the source pointers inside the captured transaction. The active root and original source must still match; a stale success or failure returns a conflict without compensation or history. Its inverse restores both pointers, including the absence of a file id or a buffer id, only for an eligible audio clip. A clip's source is its file, its cached buffer or both; a clip with no file renders from the buffer and stays without one.
- A locked clip or a frozen track refuses a commit before it renders, through Arrangement's rule on the `kneadClipOperations` port, and protection that arrives during the render stops the write. Undo and redo are exempt.
- A commit drops the clip's `assetHash` because it names the original bytes; undo restores it.
- Analysis callbacks belong to the active project and captured source. Reset invalidates older runs; stale same-project runs settle their progress without publishing results.
- Pitch render assets use a deterministic identity scoped to the settled project, full source references, and effective render inputs. Keep output paths app-relative and preserve earlier renders for undo branches.
- Pitch contours and note blobs are stored per clip id in `kneadStore`. A commit clears both for the clip, because they describe audio that the render has replaced.
- The editor starts one analysis per need (no notes and no contour) or audio source, never per new store object: a run writes to the store.
- An empty projected note list keeps only notes that shift nothing: analysed notes are never persisted, and a committed shift must not apply twice.
- `getPitchHandlers` is the Knead-owned handler map for `commitPitchEdit` and its `restoreClipFileId` inverse; the composition root registers both together, and Command never imports them (ADR 0011).

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

- `pnpm guard --profile focused -- pnpm test:run <changed-spec>`
- PR CI checks module boundaries; inspect that result after cross-module changes.
