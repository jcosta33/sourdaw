---
type: adr
id: 0067
title: The stereo widener's steep mono-bass crossover is an explicit switch
status: accepted
date: 2026-12-04
owner: The Sourdaw team (extends ADR 0064 to the widener's mono-bass filter, issue 7555)
sources:
    - src/modules/Arrangement/models/PluginDescriptors/BuiltinEffectDescriptors.ts
    - src/modules/Arrangement/models/StoredDeviceParameterMigration.ts
    - src/modules/AudioEngine/engine/AdjustmentBusNode.ts
    - src/modules/AudioEngine/services/deviceResolution.ts
    - src/modules/AudioEngine/repositories/devices/modulation/createStereoWidener.ts
    - src/modules/AudioEngine/repositories/devices/modulation/applyStereoWidenerParams.ts
    - src/modules/AudioEngine/repositories/devices/modulation/__tests__/createStereoWidenerMonoBass.spec.ts
    - src/modules/PluginHost/useCases/faustEngine/dsp/stereo-widener.dsp
    - src/modules/Arrangement/models/PluginDescriptors/FaustEffectDescriptors.ts
    - src/modules/PluginHost/__tests__/faustSoundProfiles.ts
    - src/modules/PluginHost/useCases/faustEngine/__tests__/shippedDspSoundPreservation.spec.ts
    - src/modules/PluginHost/useCases/faustEngine/__tests__/stereoWidenerDspBehavior.spec.ts
---

# 0067 — The stereo widener's steep mono-bass crossover is an explicit switch

## Context

`builtin-stereo-widener` high-passes its side signal at `width-mono-bass`. The filter was one Web
Audio `highpass` at the node's default Q of 1 dB: a 12 dB/oct slope with a resonant bump, so a side
tone at the crossover came out at about 1.12 of its level and, with width above 1, side energy just
below the crossover rose instead of falling (measured in Chromium by
`createStereoWidenerMonoBass.spec.ts`: 1.122 at the crossover, −10.9 dB an octave below).

The fix is a 4th-order Linkwitz-Riley high-pass, two Butterworth stages in series: −6 dB at the
crossover, 24 dB/oct below it, no gain above unity anywhere. It changes the sound of every stored
widener, every preset, recipe, template and demo that was voiced on the old filter, and every frozen
track that printed it.

## Decision

1. **The steep crossover is a declared switch parameter, `width-mono-bass-steep`** ("Steep Mono
   Bass", `bool`, 0..1, default 1, not automatable). On, both stages are Butterworth high-passes
   (Q −3.01 dB, which is 1/√2 in the decibels Web Audio reads Q in). Off is exactly the old graph:
   stage one a high-pass at the node's default Q, stage two an identity (a `peaking` filter at 0 dB
   gain, which the Audio EQ Cookbook formula makes H = 1).
2. **A new device starts on.** The declared default is 1 and `addDevice` writes every declared
   parameter's value.
3. **A stored device without the value reads as off.** `STORED_PARAMETER_FILLS` gains
   `{ builtin-stereo-widener, width-mono-bass-steep, legacyValue: 0 }`, so a record that predates the
   switch is filled with 0 on the way in and a 0 is stored back as absence on the way out, exactly as
   ADR 0064 does for Auto Makeup with the polarity reversed. Saved projects, frozen-track signatures
   and undo histories keep their sound, and an unrelated edit never writes the key into a legacy
   record.
4. **The factory builds the steep graph and the applier switches it.** Every device is created and
   then handed its stored `parameterValues` in the same synchronous step, before it is connected, so
   a legacy device never plays a block with the steep graph and a steep device never plays one with
   the legacy graph. A parameter write that does not carry the key leaves the graph as it is.
5. **Sites that place a widener state the switch on.** New content that names the widener's
   parameters states `width-mono-bass-steep: 1` so an absent key never silently selects the legacy
   graph: the mix recipes' insert steps, the project templates and the Nebula Drift demo. A recipe
   step that retunes an existing widener sets it to 1, because the recipe's claims are measured on
   the steep law. A plain device add starts on from the descriptor default.
6. **The adjustment bus's width layer keeps the legacy filter.** `AdjustmentBusNode` builds a
   widener for a `stereo-width` adjustment layer from the layer's own settings, which never stored the
   switch, so a stored width layer would otherwise change sound with this decision. Its construction
   site hands the device `width-mono-bass-steep: 0` before the layer's translated parameters, and no
   other adjustment effect is touched.

7. **The Faust Stereo Widener follows the same law** (issue 7693). `faust-stereo-widener` carries
   `mono_bass_steep` (`bool`, 0..1, default 1, not automatable), declared in the DSP as an hslider so
   its compiled default matches the descriptor. On, the side signal passes two cascaded 2nd-order
   Butterworth high-passes (Linkwitz-Riley 4); off, the original first-order high-pass. A new
   device starts on, and `STORED_PARAMETER_FILLS` reads a stored device without the key as off, so
   saved projects keep the first-order sound. `mono_bass` 0 stays an exact identity at width 100.
   The frozen pre-upgrade sound fixture records that saved sound is unchanged: the preservation
   spec's post-capture control table (`POST_CAPTURE_CONTROLS`) declares this control with its
   default, range and legacy value 0, renders the frozen widener cases with it off, and still
   requires the frozen PCM within the unchanged tolerance and the rest of the compiled UI to equal
   the frozen UI. No recipe, template or demo places this device, so no site restates the switch.

## Alternatives considered

| Alternative                                  | Why rejected                                                                                          |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Replace the filter for every widener         | Changes the sound of every stored project, preset and template, as ADR 0064 found for the compressor. |
| Add the second stage as a second node chain  | A switchable pair keeps one graph for both readings and one place that names the legacy sound.        |
| Bypass stage two with a gain or a disconnect | A disconnect rewires a live graph; a 0 dB peaking filter is an exact identity and changes no wiring.  |

## Consequences

- A widener device added from now on cuts the side below its crossover by 24 dB/oct. Turning Steep
  Mono Bass off restores the old, resonant 12 dB/oct sound. The one exception is the widener a
  `stereo-width` adjustment layer builds, which keeps the legacy filter (decision 6).
- The mix recipes that retune an existing widener gain one `setDeviceParameter` turning the switch on.
- The switch lives entirely in the Web Audio graph, live and offline alike, and the acceptance render
  law reads it the same way (a missing key means the old single resonant stage).
