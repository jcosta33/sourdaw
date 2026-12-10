---
type: adr
id: 0069
title: The stereo widener's Steep Mono Bass switch crossfades two parallel filter paths
status: accepted
date: 2026-12-09
owner: The Sourdaw team (supersedes decision 4 and decision 1's off graph of ADR 0067, issue 7727)
sources:
    - .agents/decisions/0067-stereo-widener-steep-mono-bass-is-an-explicit-switch.md
    - src/modules/AudioEngine/repositories/devices/modulation/createStereoWidener.ts
    - src/modules/AudioEngine/repositories/devices/modulation/applyStereoWidenerParams.ts
    - src/modules/AudioEngine/services/deviceResolution.ts
    - src/modules/AudioEngine/repositories/devices/modulation/__tests__/createStereoWidenerMonoBass.spec.ts
    - https://github.com/jcosta33/sourdaw/issues/7727
---

# 0069 — The stereo widener's Steep Mono Bass switch crossfades two parallel filter paths

## Context

ADR 0067 made the widener's 4th-order Linkwitz-Riley mono-bass crossover an explicit switch,
`width-mono-bass-steep`, and realised it with one pair of high-pass stages whose coefficients the
applier rewrote: Butterworth Q on both stages for on, the default Q and a 0 dB `peaking` identity
for off (its decision 1 names that off graph, its decision 4 the switching). A `BiquadFilterNode` keeps its state across a coefficient change, so a
hand toggle during playback stepped the side waveform in one sample. On a side tone at a 200 Hz
crossover the step measured about 14 times the tone's steady slope in a Chromium render: an
audible click on bass-side content (issue 7727).

This ADR supersedes ADR 0067's decision 4 and the off graph its decision 1 describes (stage one a
high-pass at the default Q followed by a 0 dB `peaking` identity stage): off is now a separate
legacy filter path, reached by a gain crossfade. The rest of decision 1 (the switch, its range and
its on Q), ADR 0067's other decisions (its defaults, the stored fill, the sites that state it on,
the adjustment layer's legacy filter) and both responses are unchanged.

## Decision

1. **Both filters always run.** The side signal feeds the steep pair (two Butterworth high-passes,
   Q −3.01 dB) and, in parallel, the legacy filter (one high-pass at Web Audio's default 1 dB Q; the
   old identity stage is left out, so the response is the old graph's). Each path ends in its own
   gain, and the two gains sum into the side path. Every filter follows `width-mono-bass`, live and
   in offline automation. No toggle changes a filter's type or Q, creates a node, or rewires.
2. **The first write selects; later writes crossfade.** A device's first write of the switch is its
   stored value, handed over as it is built, and sets the two gains outright (1 and 0), so a legacy
   device never plays a block of the steep path and an offline render of a stored value prints one
   path. A write that repeats the current position does nothing, so a rebuild's parameter replay is
   silent. A write that changes it is a hand toggle.
3. **A toggle is a 10 ms equal-gain linear crossfade, one render quantum ahead.** The two gains
   ramp complementarily (their sum stays 1) over 10 ms, starting one render quantum after the
   context's `currentTime`, so the render thread meets the fade from its first frame rather than
   part-way through. 10 ms reads as instant and keeps the fade's spectral spread within about
   100 Hz of the bass it carries.
4. **A toggle during a running fade turns it around where it is.** The applier tracks each fade's
   start, levels and length, works out the level the fade has reached at the new start, ends the
   running fade on its own line at that point and fades from there to the new target. It never
   reads a gain's `value`, which trails the fade.

## Alternatives considered

| Alternative                                  | Why rejected                                                                                                               |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Rewrite one filter pair's coefficients       | ADR 0067's mechanism: the biquad state meets new coefficients and steps the side waveform, a click on every hand toggle.   |
| Disconnect and reconnect the two paths       | Rewires a live graph and cuts between the paths in one sample, the same step as a coefficient rewrite.                     |
| A level-compensating (equal-power) crossfade | The two paths are neither identical nor uncorrelated, so no fixed law holds the level; the dip below is bounded and brief. |

## Consequences

- A hand toggle of Steep Mono Bass is click-free; the change reaches the output within about 13 ms
  (one render quantum and the 10 ms fade).
- The paths differ in magnitude and phase near the crossover, so for those 10 ms an equal-gain fade
  does not hold the level exactly: a side tone just below the crossover dips at the fade's midpoint
  by up to about 2.7 dB below the mean of the two positions' levels (about 2.4 dB at the crossover,
  under 0.5 dB from three times the crossover up).
- Every widener runs one biquad more than a single filter path would.
- The one-quantum lead assumes the render thread runs at most one quantum ahead of `currentTime`.
  On a live context with a larger output buffer it can run further ahead; the fade then starts
  part-way through, stepping the gains by the share of the fade it missed (a tenth of the level
  change per millisecond), which is still far smaller than the full switch it replaces.
