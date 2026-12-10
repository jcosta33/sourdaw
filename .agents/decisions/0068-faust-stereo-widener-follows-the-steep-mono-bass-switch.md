---
type: adr
id: 0068
title: The Faust Stereo Widener follows the steep mono-bass switch
status: accepted
date: 2026-12-09
owner: The Sourdaw team (extends ADR 0067 to the Faust widener, issue 7693)
sources:
    - src/modules/PluginHost/useCases/faustEngine/dsp/stereo-widener.dsp
    - src/modules/Arrangement/models/PluginDescriptors/FaustEffectDescriptors.ts
    - src/modules/PluginHost/__tests__/faustSoundProfiles.ts
    - src/modules/PluginHost/useCases/faustEngine/__tests__/shippedDspSoundPreservation.spec.ts
    - src/modules/PluginHost/useCases/faustEngine/__tests__/stereoWidenerDspBehavior.spec.ts
---

# 0068 — The Faust Stereo Widener follows the steep mono-bass switch

## Context

[ADR 0067](0067-stereo-widener-steep-mono-bass-is-an-explicit-switch.md) made the built-in widener's
Linkwitz-Riley mono-bass crossover an explicit Steep Mono Bass switch. `faust-stereo-widener`
high-passes its side signal at `mono_bass` with a first-order filter and has the same gentle slope,
so it takes the same law (issue 7693).

## Decision

**The Faust Stereo Widener follows the same law.** `faust-stereo-widener` carries `mono_bass_steep`
(`bool`, 0..1, default 1, not automatable), declared in the DSP as an hslider so its compiled default
matches the descriptor. On, the side signal passes two cascaded 2nd-order Butterworth high-passes
(Linkwitz-Riley 4); off, the original first-order high-pass. The switch is smoothed (`si.smoo`), so
flipping it mid-playback crossfades between the two filters without a click. A new device starts on,
and `STORED_PARAMETER_FILLS` reads a stored device without the key as off, so saved projects keep the
first-order sound. `mono_bass` 0 stays an exact identity at width 100.

The frozen pre-upgrade sound fixture records that saved sound is unchanged: the preservation spec's
post-capture control table (`POST_CAPTURE_CONTROLS`) declares this control with its type, default,
range and legacy value 0, renders the frozen widener cases with it off, and still requires the frozen
PCM within the unchanged tolerance and the rest of the compiled UI to equal the frozen UI. No recipe,
template or demo places this device, so no site restates the switch.
