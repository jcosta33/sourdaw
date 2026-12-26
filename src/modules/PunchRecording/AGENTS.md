# PunchRecording module — Agent Guidelines

Owns punch-in / punch-out recording boundaries, pre-roll / post-roll intervals, and background audio capture buffers for retrospective punch recording; does not own transport playback clock generation (Transport) or track arming / audio clip creation (Arrangement).

## Public Contract Surface

Public surface: `useCases/index.ts`, `stores/index.ts`, `presentations/views/index.ts`.

## Key Subsystems

- **Punch Store & State Machine:** `punchRecordingStore` manages punch region boundaries (in/out beats), pre-roll/post-roll values, and active recording mode.
- **Background Capture Engine:** Retrospective audio capture buffers allowing recovery and committing of audio before/after explicit punch marks.
- **Transport Synchronization:** Coordinates with Transport timeline playhead to automate record arming at exact musical boundaries.
- **Punch Controls Presentation:** `PunchRecordingControls` sets the punch region (In/Out as bars and beats, with ticks off the beat, Pre/Post in beats), toggles background capture and marks a region; the transport's playback options host it.

## Invariants & Traps

- **Boundary Invariant:** `punchIn` beat must always be strictly less than `punchOut` beat; pre-roll and post-roll values must be non-negative.
- **Buffer Teardown:** Committing or discarding background captures must cleanly release audio buffer memory references to prevent leaks.
- **Deterministic Triggering:** Punch state transitions must evaluate on exact beat boundaries without clock drift.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

```bash
pnpm guard --profile focused -- pnpm test:run <changed-spec>
```
