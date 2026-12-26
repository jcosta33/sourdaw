---
type: adr
id: 0077
title: Bacteria selects its Linear crossover revision at device creation
status: accepted
date: 2026-12-26
owner: The Sourdaw team
sources:
    - crates/daw-dsp/src/bacteria/crossover.rs
    - crates/daw-dsp/src/bacteria/engine.rs
    - crates/daw-dsp/src/bacteria/mod.rs
    - crates/daw-engine/src/scheduler.rs
    - crates/sourdaw-native/src/commands/graph.rs
    - src/modules/Arrangement/handlers/device/handleAddDevice.ts
    - src/modules/Arrangement/models/PluginDescriptors/BacteriaDescriptor.ts
    - src/modules/AudioEngine/engine/BacteriaNode.ts
    - src/modules/AudioEngine/worklets/bacteriaProcessor.ts
    - src/modules/AudioEngine/repositories/deviceLatency/measureLatentDeviceLatency.ts
    - src/modules/AudioEngine/repositories/deviceStrategy/NativeDspDeviceStrategy.ts
---

# 0077 — Bacteria selects its Linear crossover revision at device creation

## Context

Bacteria's Linear crossover splits each band with a 127-tap FIR pair. The High
band is the delayed input minus Low, so a neutral sum can be correct even when
the bands are not isolated. The original FIR design applies the minimum of its
Blackman window at zero lag and can leave an unusably small DC sum unnormalized.
At 48 kHz with a 19,726 Hz split and 24 dB slope, a 1 kHz tone measured almost
no Low output; at 96 kHz with a 20 Hz split and 36 dB slope, DC likewise went
almost entirely to High. Soloing, muting or processing bands differently makes
that routing audible even though their neutral sum still recombines.

Changing the filter for every device would change the sound of projects, presets,
templates and frozen material made with the original response. The revision must
be known before the first rendered block and must not follow the selected phase
mode or a morph corner.

## Decision

1. **A corrected Linear design is chosen at construction.** It uses the same
   low-pass prototype and a Blackman taper centered on zero lag, with positive,
   finite DC normalization. High remains the exact complementary output. The
   original Linear arithmetic remains available for existing devices, and
   minimum-phase processing does not change. Each split still uses 127 taps and
   reports 63 frames of delay; cascaded splits keep the existing alignment law.
2. **A fresh Bacteria Add captures revision 2 in its command and project
   record.** The private `linearCrossoverRevision` internal value is not an
   automatable parameter, morph value, user-facing switch or mutable DSP setter.
   Undo and redo use the recorded Add's captured value. A recorded Add or macro
   step without the capture stays absent when replayed; authenticated command
   arguments stay exact and remain subject to their existing descriptor checks.
3. **Absence and unsupported finite revisions keep the original sound.** Only
   the exact raw value `2` selects the corrected constructor. Existing devices,
   presets and templates lacking the key remain Legacy, including after a phase
   mode change. Unsupported finite values are preserved in the record and select
   Legacy, following Dutch Oven's creation-version precedent. Reading a legacy
   record or editing it for another reason does not fill the key.
4. **Every carrier makes the same construction choice.** Live Web Audio passes
   the choice into the worklet before initialization; the offline device and its
   latency probe make it from the captured project values. Native graph mapping
   checks the raw value before narrowing and constructs the corresponding Rust
   body. No carrier changes revision by sending a later scalar control.
5. **A corrected-revision split at or above Nyquist is a delayed Low identity and silent High.**
   An undefined or unrepresentable normalized prototype takes that same reserved
   response, preserving the signal and the split's delay without a callback
   panic or allocation. This does not change the stored cutoff or broaden the
   parameter's public range.

## Alternatives considered

| Alternative                                            | Why rejected                                                                                          |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Replace the Linear filter for every device             | Changes already voiced and soloed projects and their later exports.                                   |
| Upgrade when Linear mode is selected                   | Makes an old device change sound on a mode gesture and loses its creation identity.                   |
| Expose a live revision switch or automatable parameter | Lets a saved sound change during playback or morphing and adds a control unrelated to musical intent. |
| Keep only neutral-sum tests                            | Complementary bands can sum correctly while routing a tone or DC to the wrong band.                   |

## Consequences

A new Bacteria device can produce different results from an old device with the
same visible settings when Linear bands are soloed, muted or treated unequally.
Existing unmarked material keeps its original path. The fixed tap budget limits
low-frequency resolution: in a local corrected-filter measurement at 48 kHz,
24 dB slope and a 20 Hz corner, the first 90% amplitude crossing lay between
180 and 185 Hz and the first 10% crossing between 805 and 810 Hz on a 5 Hz grid.
The corrected filter does not promise a sharper low-frequency transition or an
ideal slope at every sample rate. Parallel Mix phase behavior is a separate
contract and is not changed by this decision.
