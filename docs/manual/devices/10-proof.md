# Proof — Mastering

Proof is a mastering chain: equaliser, four-band dynamics, stereo imager, harmonic exciter, and
limiter, plus delivery targets and loudness meters. Reach for it on a mix bus or a master when the
job is a finish, not a single effect.

New devices open with **Chain** selected. Section selection and **A/B compare** belong to the open
panel and are not saved with the project.

**Type** Audio effect · **Category** Mastering · **Load from** Sidebar → Effects → Proof

<!-- ac: SPEC-effects-mastering-ui/AC-008 -->

## At a glance

- Seven tabs: **Chain**, **EQ**, **Dynamics**, **Imager**, **Exciter**, **Limiter**, and **Metering**.
- Five modules in series: **EQ**, **Dynamics**, **Imager**, **Exciter**, **Limiter**.
- The header holds the preset slot (previous/next arrows and **Presets** menu) and **A/B compare** (**A dry** / **B wet**). An edited patch reads `Custom · <preset name>`.
- The tab row displays **Latency** (in samples and ms) and, on the five module tabs, the active module's toggle button.
- On the six non-Chain tabs, a shared 42 px **Readings** footer strip shows **Input**, **Output**, **True peak**, **Integrated** (target menu and **Reset loudness**), **Short-term**, **Range**, **Correlation**, and **Reduction**.

## First moves

1. Add Proof to a bus or the master and play the mix through it.
2. Leave **Target** on **Streaming (−14 LUFS)** unless you are delivering somewhere else.
3. Watch **Output** and **True peak**. The limiter starts at **Ceiling** −1.0 dBTP.
4. Use **Chain** to set **Input** / **Output** gain, reorder modules, and adjust each stage's main controls (**Low shelf**, **High shelf**, **Threshold**, **Width**, **Mono below**, **Drive**, **Ceiling**, **Release**), then visit each module tab for full detail.
5. Switch to **A dry** to compare with **B wet**. Return to **B wet** to hear the chain.

## Header and tabs

The seven tabs are **Chain**, **EQ**, **Dynamics**, **Imager**, **Exciter**, **Limiter**, and
**Metering**. **Chain** replaces the older Macros and Signal Chain sections. Section selection is
not saved with the project.

- **Presets:** Step through factory presets with the previous/next arrows, or open the **Presets** menu. Choosing the current preset reapplies it. Once any parameter diverges from a factory preset, the slot reads `Custom · <preset name>`.
- **A/B compare:** Switch between **A dry** and **B wet** (**B wet** is the default).
- **Latency:** Shown at the right of the tab row in samples and milliseconds.
- **Module toggle:** Shown at the far right of the tab row when viewing **EQ**, **Dynamics**, **Imager**, **Exciter**, or **Limiter** (not shown on **Chain** or **Metering**).

## Target

**Target** is a delivery goal for the loudness warning, not a loudness processor. It does not write
**Ceiling**. Selecting a target immediately writes its LUFS into the goal the alert uses, and
choosing the current target reapplies it.

You can choose a target from the **Target** list on the **Chain** loudness screen or from the
**Integrated** popover menu in the footer strip on any of the six other tabs.

A saved project can carry a custom goal (−60 to 0 LUFS). On **Chain** and in the **Integrated**
popover, a saved custom target displays **Custom** and its LUFS value with no factory radio row
selected.

| Row           |     Goal |
| ------------- | -------: |
| **Club / DJ** |  −6 LUFS |
| **CD**        |  −9 LUFS |
| **Streaming** | −14 LUFS |
| **Podcast**   | −16 LUFS |
| **Broadcast** | −23 LUFS |

A loudness warning appears when integrated loudness is more than 1 LU above that goal — below the
**Integrated** readout on **Chain**, and in a 28 px alert line above the footer strip on the other
six tabs. Its message depends on the selected target.

Loading a factory preset can also write **Ceiling**. Selecting a **Target** does not.

## Ceiling and compare

**Ceiling** ranges from −12.0 to 0.0 dBTP (step 0.1) and defaults to −1.0 dBTP. It sets the limiter
ceiling. Later stages and positive **Output** gain can raise the final peak above it.

With Proof enabled, **A dry** returns latency-aligned raw input at unity, bypassing input and output
gain, the modules, and dither. Integrated loudness and LRA hold in dry mode while peak, momentary,
and short-term readings continue. **B wet** is the default. A/B is not saved with the project.

**Reset loudness** resets integrated loudness, true peak, and loudness range. It lives beside
**Integrated** on **Chain**, inside the **Integrated** popover menu in the footer strip on the
other six tabs, and under **Gain applied** in **Metering**. Momentary and short-term readings
continue.

## Chain

**Chain** combines the 30-second loudness view with the signal chain. It has no footer strip.

Top section:

- **Loudness** chart: last 30 seconds of momentary output (`0` to `−36 LUFS`, amber above target), white target line, and white integrated triangle.
- **Target** list: the five delivery targets alongside the chart (or **Custom** and its LUFS value for a saved custom goal).
- **Integrated** readout: whole-song integrated LUFS (shows `−∞` until audio registers), delta or loudness warning alert, **Short-term**, **Loudness range**, and **Reset loudness**.

Bottom section (in signal order):

- **In** tap meter (reads before **Input** gain) and **Input** gain knob (`−24.0` to `+24.0 dB`, step `0.5`, default `0.0 dB`), with momentary input LUFS and peak readouts.
- Five reorderable module stages (**EQ**, **Dynamics**, **Imager**, **Exciter**, **Limiter**). Each stage has an on/off toggle button, earlier/later move arrows, a mini screen, stage knobs, and a peak tap meter after the stage. **Exciter** starts off and the other four modules start on.
- **Output** gain knob (`−24.0` to `+24.0 dB`, step `0.5`, default `0.0 dB`), with momentary output LUFS and `dBTP peak` readouts (turns danger colour above `−1.0 dBTP`).

| Stage        | Chain knobs                   | Range                      | Default            | What it does                                                                                             |
| ------------ | ----------------------------- | -------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------- |
| **EQ**       | **Low shelf**, **High shelf** | −18.0 to +18.0 dB          | 0.0 dB             | Controls band 2 (**Low shelf**) and band 7 (**High shelf**) gain directly (step 0.5 dB).                |
| **Dynamics** | **Threshold**                 | −60.0 to 0.0 dB            | −20.0 dB           | Shows band 1 (**Sub**) and shifts all four dynamics band thresholds together, preserving offsets.        |
| **Imager**   | **Width**                     | 0 to 200% (0–2)            | 100%               | Shows **Hi-Mid** and moves **Hi-Mid** and **High** widths together, preserving offsets (step 0.01 / 1%). |
| **Imager**   | **Mono below**                | 40 to 200 Hz               | 80 Hz              | Lowest split while **Auto mono bass** is on; dimmed with tooltip when **Auto mono bass** is off.        |
| **Exciter**  | **Drive**                     | 0.00 to 1.00               | 0.20               | Shows **Low-Mid** and moves all four band drives together; enables bands above 0.01 if all are off.      |
| **Limiter**  | **Ceiling**, **Release**      | −12.0–0.0 dBTP / 10–500 ms | −1.0 dBTP / 100 ms | Sets limiter ceiling (step 0.1 dBTP) and release (step 1 ms).                                            |

## EQ

Eight bands, shown on an interactive Mid/Side frequency response curve (white **Mid** sum, dashed
lavender **Side** sum, shared blue where they agree), an 8-band selector row at the bottom, and a
right-hand band inspector. Opening the tab selects **3 Low-Mid** by default (not saved).

Click a band's lamp button to switch it on or off, click its readout cell or curve handle to select
it, or drag handles directly on the curve (or nudge them with the arrow keys when focused).

On **High-pass** and **Low-pass**, **Gain** is stored and does not change the sound — its knob is
dimmed with a tooltip and keeps its value while vertical curve drags are ignored.

| Band             | Type           | Frequency | Gain   | Q   | Enabled |
| ---------------- | -------------- | --------- | ------ | --- | ------- |
| **1 Low cut**    | **High-pass**  | 30 Hz     | 0.0 dB | 0.7 | off     |
| **2 Low shelf**  | **Low shelf**  | 80 Hz     | 0.0 dB | 0.7 | on      |
| **3 Low-Mid**    | **Peak**       | 250 Hz    | 0.0 dB | 1.0 | on      |
| **4 Mid**        | **Peak**       | 800 Hz    | 0.0 dB | 1.0 | on      |
| **5 High-Mid**   | **Peak**       | 2.5k      | 0.0 dB | 1.0 | on      |
| **6 High**       | **Peak**       | 6.0k      | 0.0 dB | 1.0 | on      |
| **7 High shelf** | **High shelf** | 12.0k     | 0.0 dB | 0.7 | on      |
| **8 High cut**   | **Low-pass**   | 18.0k     | 0.0 dB | 0.7 | off     |

| Control   | Range                                                    | Default  | What it does                                                   |
| --------- | -------------------------------------------------------- | -------- | -------------------------------------------------------------- |
| Frequency | 20 Hz to 20.0k (step 1 Hz, log)                          | per band | Centre or cutoff. Band-row chips print `k` at 1 kHz and above. |
| Gain      | −18.0 to +18.0 dB (step 0.5 dB)                          | 0.0 dB   | Boost or cut. Unused on **High-pass** and **Low-pass**.        |
| Q         | 0.1 to 10.0 (step 0.1, log)                              | per band | Filter width.                                                  |
| Type      | **Peak · Low shelf · High shelf · High-pass · Low-pass** | per band | Filter shape.                                                  |
| Channel   | **L/R · Mid · Side**                                     | **L/R**  | Stereo, mid only, or side only.                                |

## Multiband Dynamics

Four bands: **Sub**, **Low-Mid**, **Hi-Mid**, **High**. The tab header toggle bypasses the module
(dimming the view and clearing live reductions to `0.0` while keeping controls active).

- **Level map:** 16 steady input lines (−45 to 0 dB in 3 dB steps) over frequency through the LR-4 crossovers and 6 dB soft knee, with threshold lines and live amber gain-reduction markers.
- **Auto makeup / Makeup:** Readout of each band's automatic makeup gain (half the reduction it would get at 0 dB). If a saved project patch disables auto makeup, the heading reads **Makeup** and lists each band's saved makeup gain instead.
- **Crossovers:** Three splits (**Low**, **Mid**, **High**), defaulting to `120 Hz`, `1 kHz`, and `8 kHz`. Each knob clamps against its neighbours so splits stay strictly ascending (stored range 20 Hz to 20.0k).
- **Band cells:** Each band shows its live reduction in dB, **Threshold**, **Ratio**, **Attack**, **Release**, and a 300 ms step-response screen showing reduction during and after a −6 dB tone.

Knee, makeup, auto makeup, and per-band bypass have no panel controls; they remain in the patch
format for saved projects, and auto makeup / saved makeup is displayed only as a readout.

| Band        | Threshold | Ratio | Attack | Release |
| ----------- | --------: | ----: | -----: | ------: |
| **Sub**     |  −20.0 dB | 2.0:1 |  10 ms |  100 ms |
| **Low-Mid** |  −18.0 dB | 2.0:1 |  10 ms |  100 ms |
| **Hi-Mid**  |  −16.0 dB | 1.5:1 |   5 ms |   80 ms |
| **High**    |  −14.0 dB | 1.5:1 |   3 ms |   60 ms |

| Control       | Range                      | What it does                   |
| ------------- | -------------------------- | ------------------------------ |
| **Threshold** | −60.0 to 0.0 dB (step 0.5) | Level where reduction begins.  |
| **Ratio**     | 1.0 to 20.0 (step 0.5)     | How hard the band compresses.  |
| **Attack**    | 1 to 200 ms (step 1)       | How quickly reduction engages. |
| **Release**   | 10 to 2000 ms (step 1)     | How quickly reduction lets go. |

## Stereo Imager

The tab header toggle bypasses the module. The **Stereo width** screen traces 29 evenly panned
signals from **Left** through **Centre** to **Right** over frequency (amber where pushed past
the speakers).

Width `0` reads **Mono**; any other value prints as a percentage of the 0–2 knob (`1.00` → `100%`).
While **Auto mono bass** is on, **Sub** is overridden to **Mono** with a dimmed knob arc and
tooltip while preserving its stored width; turning **Auto mono bass** off dims **Mono below**,
keeps its stored frequency, and holds the first crossover at its last active frequency (`120 Hz`
if it was never on). The mid and high crossovers are fixed at `1 kHz` and `8 kHz`.

| Band        | Default width |
| ----------- | ------------- |
| **Sub**     | **Mono** (0%) |
| **Low-Mid** | 80%           |
| **Hi-Mid**  | 100%          |
| **High**    | 130%          |

| Control            | Range                      | Default  | What it does                                              |
| ------------------ | -------------------------- | -------- | --------------------------------------------------------- |
| **Width** knobs    | 0 to 2 (0–200%, step 0.01) | per band | Stereo width of that band.                                |
| **Auto mono bass** | On / Off                   | On       | Forces bass below **Mono below** to mono.                 |
| **Mono below**     | 40 to 200 Hz (step 1 Hz)   | 80 Hz    | First crossover frequency while **Auto mono bass** is on. |

**Correlation** shows the live stereo correlation (−1 to +1) and bar meter measured after the
Imager stage, even when the Imager is bypassed, and holds its reading in **A dry**.

## Harmonic Exciter

Four band rows (**Sub**, **Low-Mid**, **Hi-Mid**, **High**) paired with a 4-lane harmonic screen
(**Curve**, **Before** / **After** one cycle of a −6 dB sine, and the **2nd** to **11th** harmonics
from −80 to −12 dB). The module starts off, and every band starts disabled (off bands dim to 40%).
Band splits are fixed at `120 Hz`, `1 kHz`, and `8 kHz` (a tooltip on **High** notes that most of
its harmonics lie above 20 kHz).

| Band        | Type     | Drive | Blend | Enabled |
| ----------- | -------- | ----- | ----- | ------- |
| **Sub**     | **Tape** | 0.20  | 0.30  | off     |
| **Low-Mid** | **Tape** | 0.20  | 0.30  | off     |
| **Hi-Mid**  | **Tape** | 0.20  | 0.30  | off     |
| **High**    | **Tape** | 0.30  | 0.40  | off     |

| Control         | Range                               | What it does                           |
| --------------- | ----------------------------------- | -------------------------------------- |
| Band switch     | On / Off                            | Enables that band's saturator.         |
| Saturation type | **Tape · Tube · Transistor · Warm** | Saturation curve.                      |
| **Drive**       | 0.00 to 1.00 (step 0.01)            | How hard the saturator is hit.         |
| **Blend**       | 0.00 to 1.00 (step 0.01)            | Mix of excited and clean in that band. |

Turn the module toggle on in the tab row to hear the exciter. On **Chain**, the **Drive** knob
can enable bands when all are off.

## Limiter

On by default. The left column shows live **Reduction** in dB (`0.0` when bypassed), **True peak**
(turns danger colour above `−1.0 dBTP`), **Before** and **After** tap peaks, and the three limiter
knobs. The right side pairs **Before the limiter** and **After the limiter** tap meters with a
fixed 468 ms test-passage **Limiting** screen showing ceiling, lookahead, and gain reduction.

Below the divider, **Dither** selects the dither algorithm and **Bits** selects 16- or 24-bit
quantization, alongside a 10 ms −84 dBFS sine **Dither result** screen. Dither runs even when the
limiter is bypassed. When **Dither** is **Off**, **Bits** keeps its stored value and has no effect
(noted in its tooltip).

| Control       | Range                         | Default   | What it does                                                          |
| ------------- | ----------------------------- | --------- | --------------------------------------------------------------------- |
| **Ceiling**   | −12.0 to 0.0 dBTP (step 0.1)  | −1.0 dBTP | Limiter ceiling before later stages and output gain.                  |
| **Lookahead** | 0.5 to 10.0 ms (step 0.5)     | 5.0 ms    | Extra delay so reduction can start before the peak.                   |
| **Release**   | 10 to 500 ms (step 1)         | 100 ms    | How quickly reduction lets go.                                        |
| **Dither**    | **Off · TPDF · Noise shaped** | **Off**   | Dither after all modules, before output gain.                         |
| **Bits**      | **16 · 24**                   | **16**    | Word length for dither. Only matters while **Dither** is not **Off**. |

## Metering

- **Loudness:** 30-second history (−4 to −36 LUFS) with momentary area/line (amber above target), thick lavender 30-sample short-term line, white target line, integrated triangle, right-hand 64-bin level histogram, and 10th–95th percentile range bracket.
- **Gain applied:** Output LUFS minus input LUFS (`—` if silent), side-by-side level bars, and **Reset loudness**.
- **Tonal balance:** 100-bar output spectrum compared against the Harman (±3 dB) target band (0 to −46 dB; **Club / DJ** applies EDM adjustments to both the target curve and the ±3 dB band). When the analyser is missing, the notice reads `Spectrum analyser unavailable — showing the target curve only`.
- **Correlation:** Live stereo correlation readout and arc gauge (−1 to +1); turns danger colour and announces an alert below `0.3`.

## Readings and meters

| Readout                                 | Shows                                                                                               |
| --------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **Input** / **Output** (Chain & strip)  | **Input** measures before **Input** gain; **Output** measures Proof's output (400 ms momentary LUFS) |
| **True peak** (strip & Limiter)         | Maximum measured Proof output true peak across A/B since reset; danger colour above `−1.0 dBTP`     |
| **Range** / **Loudness range**          | Loudness range since reset, in LU; held in dry mode                                                 |
| **Integrated**                          | Integrated LUFS since reset; held in dry mode                                                       |
| **Short-term**                          | Short-term LUFS (3 s)                                                                               |
| **Correlation**                         | Stereo correlation at the Imager stage; held in **A dry**                                           |
| **Reduction**                           | Live limiter gain reduction                                                                         |
| **Latency** (tab row)                   | Delay the chain is adding, in samples and ms                                                        |

## Automation and control

These panel controls have automation lanes:

| On the panel    | In automation lanes |
| --------------- | ------------------- |
| **Input** Gain  | Input Gain          |
| **Output** Gain | Output Gain         |
| **Ceiling**     | Ceiling             |

Section selection, Target, A/B, module on/off, EQ bands, dynamics, imager,
exciter, limiter Release and Lookahead, dither, chain order, and Reset loudness do not appear as
lanes.

Target, module on/off, EQ bands, dynamics, imager, exciter, limiter Release and Lookahead, dither,
and chain order still save with the project. Reset loudness is an action and stores nothing.

## See also

- [Crust](./08-crust.md) — limiter on its own, when you do not want the rest of the chain
- [Gluten](./07-gluten.md) — compressor
- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
