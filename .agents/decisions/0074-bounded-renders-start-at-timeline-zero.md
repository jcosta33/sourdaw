---
type: adr
id: 0074
title: Bounded renders start at timeline zero; voices are built just ahead of their start
status: accepted
date: 2026-12-18
owner: The Sourdaw team
sources:
    - src/modules/AudioEngine/useCases/offlineRender/resolveHistoryAwareRenderContext.ts
    - src/modules/AudioEngine/useCases/offlineRender/deferOfflineVoiceCreation.ts
    - src/modules/AudioEngine/useCases/offlineRender/scheduleTrackClips.ts
---

# 0074 - Bounded renders start at timeline zero; voices are built just ahead of their start

Accepted 2026-12-18. Records the existing render-from-zero design after it was weighed against a
bounded pre-roll and device-state restore, and the throughput fix that keeps it affordable.
Supersedes nothing.

## Decision

A range, loop or section export keeps rendering from timeline zero and crops the history
afterwards (`resolveHistoryAwareRenderContext`). It does not start from a pre-roll and does not
restore device state. A range export must stay identical to the same span cropped from a full
export.

The history is made cheap instead. The Web Audio offline scheduler builds each built-in synth and
drum-kit voice on a grid of checkpoint-segment windows (about one second; 44 160 frames at
44.1 kHz, 48 000 at 48 kHz), half to one and a half windows before the voice starts
(`deferOfflineVoiceCreation`), not all of them before the render begins. Every voice keeps its
absolute start time, so only the moment its nodes are built moves.

## Why not a pre-roll or a state restore

Several built-in devices hold state that depends on everything rendered since the context started,
not on a bounded window before the range:

- Levain's humanizer RNG advances once per note-on from engine creation. A later note's timing,
  tuning, dynamics and vibrato phase therefore depend on how many notes came before it.
- Grand Boule's mechanical-noise RNG and Toaster's 808 noise state advance per active sample.
- The Web Audio chorus, phaser and autopan LFOs run free from context time 0. So do Fermenter's
  global effects and the Dutch Oven FDN modulation.
- Tails are long: the Dutch Oven reaches about 19 s on the demos, the tape delay about 7 s under
  automation, and the Gluten opto stage about 10 s.
- A note that crosses a pre-roll start re-attacks, because the scheduler has no offset into a note.
- No worklet or wasm device exposes a state snapshot or restore.

A pre-roll could approach the null only with a pre-roll longer than the longest tail, plus every
earlier note fed to the instruments without rendering it. Even then it would leave a residual that
differs per device. A restore needs an API no device has.

## Why render-from-zero was slow, and what changed

Chromium processes every connected node on every render quantum, including a source that has not
started yet. Building every voice of a song up front made each quantum pay for all of them, so cost
grew with the total note count. A range near the end of a song cost almost a whole-song render.

Built in headless Chromium, 20 s OfflineAudioContext, oscillator→biquad→gain voices:

| Voices | Created up front | Created 1 s ahead |
| ------ | ---------------- | ----------------- |
| 2000   | 4.8x real time   | 41.6x             |
| 8000   | 0.4x real time   | 8.7x              |

A trace of a whole-song Concrete Pulse export showed the offline audio thread 89% busy, with 93%
of its V8 samples idle, meaning native graph work. The worklet and wasm DSP was about 7%.

## Consequences

- Wall time for a range still grows with its end beat; the measured range exports in the pull
  request render faster than before but can still be slower than the audio they produce, while
  whole-song exports now render faster than real time. Measured figures are in the pull request
  that introduced this record.
- The creation grid's window is one `renderInSegments` checkpoint segment (`checkpointSegmentFrames`,
  a whole number of 128-frame quanta: 44 160 frames at 44.1 kHz, 48 000 at 48 kHz) and the grid sits
  half a window off the checkpoints, so a creation suspend never takes a checkpoint's render quantum
  at every supported sample rate. A grid of whole seconds drifted onto checkpoints at 44.1 kHz.
- The null between a range and a cropped full render also needs every noise source to repeat.
  Built-in drum and synth noise is seeded (#8666), so repeated exports match; the remaining
  residual and teardown work is tracked in
  [#8653](https://github.com/jcosta33/sourdaw/issues/8653).
- Audio clip sources are still created up front. A project with many audio clips may need the same
  treatment.
