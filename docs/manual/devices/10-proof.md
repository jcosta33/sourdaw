# Proof — Mastering

Proof is a mastering chain: equaliser, four-band dynamics, stereo imager, harmonic exciter, and
limiter, plus delivery targets and loudness meters. Reach for it on a mix bus or a master when the
job is a finish, not a single effect.

The panel is labelled **Mastering desk**. New devices open with **Macros** selected.

**Type** Audio effect · **Category** Mastering · **Load from** Sidebar → Effects → Proof

<!-- ac: SPEC-effects-mastering-ui/AC-008 -->

## At a glance

- Five modules in series: **EQ**, **Dynamics**, **Imager**, **Exciter**, **Limiter**.
- **Target** sets a LUFS goal for the warning.
- The toolbar keeps **Preset** and **Target** close at hand; **A/B**, **Ceiling**, and **Reset meters** live in the **Listening comparison** area.
- The reading area shows input and output loudness, integrated loudness and peak.

## First moves

1. Add Proof to a bus or the master and play the mix through it.
2. Leave **Target** on **Streaming (−14 LUFS)** unless you are delivering somewhere else.
3. Watch **Out** and **Peak**. The limiter starts at **Ceiling** −1.0 dBTP.
4. Open **Macros** to adjust **Threshold**, **Width**, and **Drive**, then visit each module for detail.
5. Switch to **A / dry** to compare with **B / wet**. Return to **B / wet** to hear the chain.

## Mastering desk

The sections are **Macros**, **EQ**, **Dynamics**, **Imager**, **Exciter**, **Limiter**,
**Signal Chain**, and **Metering**. Section selection belongs to the open panel and is not saved
with the project. Use **Signal Chain** to see the processing order and move stages with the arrows.
The stage indicators in **Macros** follow that order.

## Target

**Target** is a delivery goal for the warning, not a loudness processor. It does not write
**Ceiling**. Selecting a target immediately writes its LUFS into the goal the alert uses.

A saved project can carry a custom goal. The custom value is displayed but cannot be selected as a factory target.

| Row           |     Goal |
| ------------- | -------: |
| **Streaming** | −14 LUFS |
| **CD**        |  −9 LUFS |
| **Club / DJ** |  −6 LUFS |
| **Broadcast** | −23 LUFS |
| **Podcast**   | −16 LUFS |

A warning appears when integrated loudness is more than 1 LU above that goal.

The warning compares integrated loudness with the selected goal. Its message depends on the target.

Loading a factory preset can also write **Ceiling**. Selecting a **Target** does not.

## Ceiling and compare

**Ceiling** ranges from −12.0 to 0.0 dBTP and defaults to −1.0 dBTP. It sets the limiter
ceiling. Later stages and positive **Output Gain** can raise the final peak above it.

With Proof enabled, **A / dry** returns latency-aligned raw input at unity, bypassing input
and output gain, the modules and dither. Integrated loudness and LRA hold in dry mode while
peak, momentary and short-term readings continue. **B / wet** is the default. A/B is not
saved with the project.

**Reset meters** resets integrated loudness, true peak and LRA. The same reset is available
in **Metering**. Momentary and short-term readings continue.

## Macros

The **IN** peak meter reads before **Input Gain**. Each stage has an on/off switch and a peak meter after it. **Exciter** starts off and the other modules start on.

**Threshold** shifts the first dynamics band threshold and the other bands with it.
**Width** moves the **Hi-Mid** and **High** widths together, preserving their offsets. **Sub** and **Low-Mid** stay unchanged. **Drive** moves all four exciter
drives, with **Low-Mid** as the representative value. Group limits preserve offsets.
The drive macro preserves enabled bands unless all are off, when values above 0.01 enable
the corresponding bands. Turn the **Exciter** header on to hear it.

| Macro         | Range       | Init value |
| ------------- | ----------- | ---------- |
| **Threshold** | −60 to 0 dB | −20 dB     |
| **Width**     | 0 to 2      | 1.0        |
| **Drive**     | 0 to 1      | 0.2        |

## EQ

Eight bands. A coloured dot enables the band. **ON / OFF** on the header bypasses the whole
equaliser.

On **HP** and **LP**, **Gain** is stored and does not change the sound — those types have no boost
or cut, only **Frequency** and **Q**.

| Band           | Type         | Frequency | Gain   | Q   | Enabled |
| -------------- | ------------ | --------- | ------ | --- | ------- |
| **Low Cut**    | **HP**       | 30 Hz     | 0.0 dB | 0.7 | off     |
| **Low Shelf**  | **Lo Shelf** | 80 Hz     | 0.0 dB | 0.7 | on      |
| **Low-Mid**    | **Peak**     | 250 Hz    | 0.0 dB | 1.0 | on      |
| **Mid**        | **Peak**     | 800 Hz    | 0.0 dB | 1.0 | on      |
| **High-Mid**   | **Peak**     | 2.5k      | 0.0 dB | 1.0 | on      |
| **High**       | **Peak**     | 6.0k      | 0.0 dB | 1.0 | on      |
| **High Shelf** | **Hi Shelf** | 12.0k     | 0.0 dB | 0.7 | on      |
| **High Cut**   | **LP**       | 18.0k     | 0.0 dB | 0.7 | off     |

| Control   | Range                                    | Default  | What it does                                                                 |
| --------- | ---------------------------------------- | -------- | ---------------------------------------------------------------------------- |
| Frequency | 20 Hz to 20.0k                           | per band | Centre or cutoff. The readout drops units and prints `k` at 1 kHz and above. |
| Gain      | −18.0 to +18.0 dB                        | 0.0 dB   | Boost or cut. Unused on **HP** and **LP**.                                   |
| Q         | 0.1 to 10.0                              | per band | Width. Printed as **Q** plus one decimal.                                    |
| Type      | **Peak · Lo Shelf · Hi Shelf · HP · LP** | per band | Filter shape.                                                                |
| Channel   | **L/R · Mid · Side**                     | **L/R**  | Stereo, mid only, or side only.                                              |

You can also drag the nodes on the EQ graph.

## Multiband Dynamics

Four bands: **Sub**, **Low-Mid**, **Hi-Mid**, **High**. Header **ON / OFF** bypasses the module.

**Crossovers:** three splits, default 120 Hz, 1.0k, 8.0k. Each knob's travel stops at its
neighbours so the splits cannot cross. The stored range is 20 Hz to 20.0k.

| Band        | Threshold | Ratio | Attack | Release |
| ----------- | --------: | ----: | -----: | ------: |
| **Sub**     |    −20 dB |     2 |  10 ms |  100 ms |
| **Low-Mid** |    −18 dB |     2 |  10 ms |  100 ms |
| **Hi-Mid**  |    −16 dB |   1.5 |   5 ms |   80 ms |
| **High**    |    −14 dB |   1.5 |   3 ms |   60 ms |

| Control   | Range         | What it does                   |
| --------- | ------------- | ------------------------------ |
| **Thr**   | −60 to 0 dB   | Level where reduction begins.  |
| **Ratio** | 1 to 20       | How hard the band compresses.  |
| **Atk**   | 1 to 200 ms   | How quickly reduction engages. |
| **Rel**   | 10 to 2000 ms | How quickly reduction lets go. |

Each band shows its gain reduction in dB.

## Stereo Imager

Header **ON / OFF**. Width 0 reads **Mono**; any other value is a percentage of the 0–2 knob
(1.00 → 100%).

| Band        | Default width |
| ----------- | ------------- |
| **Sub**     | **Mono**      |
| **Low-Mid** | 80%           |
| **Hi-Mid**  | 100%          |
| **High**    | 130%          |

| Control                        | Range        | Default  | What it does                                               |
| ------------------------------ | ------------ | -------- | ---------------------------------------------------------- |
| Width knobs                    | 0 to 2       | per band | Stereo width of that band.                                 |
| **Auto Mono Bass**             | On / Off     | On       | Lowest split follows the Hz knob after you move that knob. |
| Hz (beside **Auto Mono Bass**) | 40 to 200 Hz | 80 Hz    | That lowest split, while **Auto Mono Bass** is on.         |

**Correlation** is a meter, not a control. It measures the Imager stage in B, even when the Imager is bypassed, and holds its reading in A.

## Harmonic Exciter

Header **ON / OFF**. The module starts **OFF**, and every band starts disabled.

| Band        | Type     | Drive | Blend | Enabled |
| ----------- | -------- | ----- | ----- | ------- |
| **Sub**     | **Tape** | 0.2   | 0.3   | off     |
| **Low-Mid** | **Tape** | 0.2   | 0.3   | off     |
| **Hi-Mid**  | **Tape** | 0.2   | 0.3   | off     |
| **High**    | **Tape** | 0.3   | 0.4   | off     |

| Control     | Range                               | What it does                           |
| ----------- | ----------------------------------- | -------------------------------------- |
| Band switch | On / Off                            | Enables that band's saturator.         |
| Type        | **Tape · Tube · Transistor · Warm** | Curve.                                 |
| **Drive**   | 0 to 1                              | How hard the saturator is hit.         |
| **Blend**   | 0 to 1                              | Mix of excited and clean in that band. |

Turn the header **ON** to hear the exciter. The **Drive** macro can enable bands when all are off.

## Limiter

Header **ON / OFF**. On by default.

| Control       | Range                         | Default   | What it does                                                          |
| ------------- | ----------------------------- | --------- | --------------------------------------------------------------------- |
| **Ceiling**   | −12.0 to 0.0 dBTP             | −1.0 dBTP | Limiter ceiling before later stages and output trim.                  |
| **Release**   | 10 to 500 ms                  | 100 ms    | How quickly reduction lets go.                                        |
| **Lookahead** | 0.5 to 10.0 ms                | 5.0 ms    | Extra delay so reduction can start before the peak.                   |
| **Dither**    | **Off · TPDF · Noise Shaped** | **Off**   | Dither after all modules, before output gain.                         |
| **Bits**      | **16 · 24**                   | **16**    | Word length for dither. Only matters while **Dither** is not **Off**. |

**GR** is current gain reduction. **True Peak** turns red above −1.0 dBTP, even if **Ceiling** is
set higher than that.

## Signal Chain

**Signal Chain Order** lists **EQ**, **Dynamics**, **Imager**, **Exciter**, **Limiter**. The default
order is that list, first to last. The arrows move a module earlier or later. The sound follows the
order after input trim and before dither and output trim.

| Control         | Range             | Default | What it does                      |
| --------------- | ----------------- | ------- | --------------------------------- |
| **Input Gain**  | −24.0 to +24.0 dB | 0.0 dB  | Trim before the ordered stages.   |
| **Output Gain** | −24.0 to +24.0 dB | 0.0 dB  | Trim after the stages and dither. |

## Meters and readouts

| Readout                           | Shows                                                                                               |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| **In** / **Out** (header)         | **In** measures before **Input Gain**, **Out** measures Proof’s output (both 400 ms momentary LUFS) |
| **Peak**                          | Maximum measured Proof output true peak across A/B since reset                                      |
| **LRA**                           | Loudness range since reset, in LU; held in dry mode                                                 |
| **Integrated**                    | Integrated LUFS since reset; held in dry mode                                                       |
| **Correlation**                   | Stereo correlation at the Imager stage; held in A                                                   |
| **Limiter GR**                    | Limiter gain reduction                                                                              |
| **Input** / **Output** (Metering) | The same momentary LUFS pair                                                                        |
| **Short-term**                    | Short-term LUFS (3 s)                                                                               |
| **Loudness History**              | Momentary loudness over time, with integrated loudness and the Target as lines                      |
| **Tonal Balance**                 | This insert’s output spectrum against a target curve                                                |
| **Gain Applied**                  | Momentary output minus input loudness                                                               |
| **Momentary LUFS**                | Momentary loudness                                                                                  |
| **Reported latency**              | Delay the chain is adding, in samples (and ms when above 0). In **Signal Chain**.                   |

**Tonal Balance** follows this insert’s output. When the analyser is missing, the overlay reads **Spectrum
analyser unavailable — showing the target curve only**.

## Presets

Selecting a factory preset immediately applies its patch, including Target, Ceiling and the modules.
**Apply preset** reapplies the selected named preset. **Apply target** writes the selected target goal.

## Automation and control

These panel controls have automation lanes:

| On the panel | In automation lanes |
| ------------ | ------------------- |
| Input Gain   | Input Gain          |
| Output Gain  | Output Gain         |
| **Ceiling**  | Ceiling             |

Section selection, Target, A/B, module on/off, EQ bands, dynamics, imager,
exciter, limiter Release and Lookahead, dither, chain order, and meter reset do not appear as
lanes.

Target, module on/off, EQ bands, dynamics, imager, exciter, limiter Release and Lookahead, dither,
and chain order still save with the project. Reset is an action and stores nothing.

## See also

- [Crust](./08-crust.md) — limiter on its own, when you do not want the rest of the chain
- [Gluten](./07-gluten.md) — compressor
- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
