# Crust — Limiter

Crust is a limiter for controlling peaks on a track or bus. True peak mode uses inter-sample peak
detection. A saturation stage sits in front of the limiter and is off until you turn it on.

**Type** Audio effect · **Category** Limiter · **Load from** Sidebar → Effects → Crust

## At a glance

- Eight limiter algorithms and three starting styles.
- A **Target** menu that writes a ceiling for streaming, broadcast, and music delivery.
- Input **Gain** on a vertical strip; output **Ceiling** in dBTP.
- Optional saturation, multi-band limiting, mid-side, dither, and delta monitoring.
- Loudness meters (integrated, short-term, momentary, LRA) and a held true-peak reading.

## First moves

1. Add Crust to a track or bus and play material through it.
2. Pick a **Target**, or leave the default **Spotify / Apple Music** reading and set **Ceiling** by
   hand.
3. Raise **Gain** until **Shave** shows a few dB on the loudest hits. The ceiling is the stop, not
   the gain.
4. Turn on **True peak** if it is off — it is on by default — to use inter-sample peak detection.
5. Compare with **A=B** if you have pushed **Gain** and want to hear the limiting without the extra
   level.

## Style

**Style** choices Transparent, Punchy, and Loud select the corresponding Transparent, Punchy, and
Wall algorithms. You can then choose a different **Algorithm** explicitly.

## Target

**Target** is a delivery preset, not a loudness processor. Choosing a row other than **Custom…**
writes **Ceiling** to that row's true-peak value. **Custom…** does not touch **Ceiling**.

The device loads with **Target** on **Spotify / Apple Music** (−14 LUFS in the menu) and **Ceiling**
at −0.3 dBTP. Those two only match after you pick the row again, which writes **Ceiling** to
−1.0 dBTP.

| Group | Row | Loudness shown | Ceiling written |
|---|---|---:|---:|
| Streaming | **Spotify / Apple Music** | −14 LUFS | −1.0 dBTP |
| Streaming | **YouTube** | −14 LUFS | −1.0 dBTP |
| Streaming | **Tidal** | −14 LUFS | −1.0 dBTP |
| Streaming | **Amazon Music** | −14 LUFS | −2.0 dBTP |
| Broadcast | **EBU R128** | −23 LUFS | −1.0 dBTP |
| Broadcast | **ATSC A/85 (US TV)** | −24 LUFS | −2.0 dBTP |
| Music | **CD Master** | −9 LUFS | −0.1 dBTP |
| Music | **Club / Dance** | −8 LUFS | −0.3 dBTP |
| Music | **Hi-Fi Streaming** | −12 LUFS | −1.0 dBTP |
| Custom | **Custom…** | −14 LUFS in the menu, unused | unchanged |

The header LED reads **On target** when short-term loudness is not more than 0.25 dB *above* the
target — quieter than the target still reads **On target**. **Watch _n_ dB** appears only when
short-term exceeds the target by more than 0.25 dB.

**Custom…** has no loudness goal. The menu still prints −14 LUFS on that row because every row
shows its stored number; selecting **Custom…** does not use it. Penalty then stays at 0.0 dB and
the LED still reads **On target**, so that status is not a measurement.

## Gain and ceiling

| Control                               | Range        | Default   | What it does                                                                                           |
| ------------------------------------- | ------------ | --------- | ------------------------------------------------------------------------------------------------------ |
| **Gain**                              | 0 to +18 dB  | 0 dB      | Input push. Drag up to add gain. Hold Ctrl or Cmd for a finer drag.                 |
| **Ceiling**                           | −6 to 0 dBTP | −0.3 dBTP | The single editable ceiling field. Press Enter or move focus away to apply. Escape cancels. |
| **True peak**                         | On / Off     | On        | Uses inter-sample peak detection.                                                                      |
| **OS off · 2× · 4× · 8× · 16× · 32×** | those six    | **4×**    | Oversamples the saturator only. **OS off** is 1×. No effect while saturation is off.                   |

**Push** (top tile) is the same value as **Gain**. **Shave** is how much the limiter is taking off
right now.

**A=B** removes that input gain at the output so you can hear the limiting without the extra level.
It is off by default.

## Algorithm

The line under the chips is the panel's own description of the selected algorithm.

| Control         | Range | Default | Panel description                           |
| --------------- | ----- | ------- | -------------------------------------- |
| **Transparent** | —     | on      | Clean ceiling, no color.               |
| **Punchy**      | —     | off     | Snap and edge, rhythm.                 |
| **Dynamic**     | —     | off     | Enhances transients.                   |
| **Allround**    | —     | off     | Balanced loudness.                     |
| **Aggressive**  | —     | off     | Pushes hard.                           |
| **Bus**         | —     | off     | Glue and pump.                         |
| **Safe**        | —     | off     | Zero distortion.                       |
| **Wall**        | —     | off     | Max ceiling. **Loud** style uses this. |

| Control        | Range        | Default | What it does                                                                                                                                                                          |
| -------------- | ------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Lookahead**  | 0 to 10 ms   | 2 ms    | Extra delay for the main limiter so reduction can start before the peak. At 0 ms that adjustable look-ahead is off. **True peak** still adds its own fixed look-ahead while it is on. |
| **Attack**     | 0 to 100 ms  | Auto    | How quickly reduction engages. **Attack Auto** is on by default; while it is on, the millisecond value is ignored. Manual changes use 0.5 ms steps.                                   |
| **Release**    | 0 to 1000 ms | Auto    | How quickly reduction lets go. **Release Auto** is on by default. Manual changes use 5 ms steps. Release also stays automatic while the knob is at 0 ms, even if Auto is off.         |
| **Link Trans** | 0 to 100%    | 100%    | How much the two channels share transient reduction.                                                                                                                                  |
| **Link Rel**   | 0 to 100%    | 100%    | How much the two channels share release.                                                                                                                                              |

Turn Auto off, then move the knob, when you want a fixed time. On **Attack**, 0 ms with Auto off is
a real zero, not Auto.

## Saturation

Off by default. Drive and Mix do nothing until the section switch is on. The chips, curve, and knobs
go dim while it is off.

| Control | Range | Default | What it does |
|---|---|---|---|
| Section switch | On / Off | Off | Enables the saturator in front of the limiter. |
| **soft · hard · tape · tube · fold** | those five | **soft** | Saturation curve. |
| **Drive** | 0 to +18 dB | 0 dB | How hard the saturator is hit. **HOT** appears under the knob above +6 dB. |
| **Mix** | 0 to 100% | 0% | Blend of saturated and clean signal into the limiter. |

## Multi-band, stereo, and dither

The **Bands**, **Style**, **Stereo**, and **Dither** keys are on the **Routing** tab.

| Control | Range | Default | What it does |
|---|---|---|---|
| **Wideband · 3 bands · 5 bands** | those three | **Wideband** | Wideband, three-band, or five-band limiting. |
| **Stereo · Mid/Side** | those two | **Stereo** | Ordinary stereo, or mid-side. |
| **SC HPF** switch | On / Off | Off | High-pass on the detector so low end drives the limiter less. |
| **HPF** | 20 to 200 Hz | 60 Hz | Detector cutoff. Shown only while **SC HPF** is on. |
| **Dither** | Off · TPDF 16-bit · TPDF 24-bit · POW-R 1 · POW-R 2 · POW-R 3 | Off | Dither before the true-peak safety stage. The POW-R keys make the same noise as TPDF at the chosen bit depth. |
| **Bit depth** | 16 · 24 · 32 | **24** | Always shown. Locked while **Dither** is off, and the locked keys say to choose a dither first. TPDF 16-bit and TPDF 24-bit lock the matching depth and say so. POW-R allows 16, 24, or 32 bits. |

By default, **3 bands** splits at 80 Hz and 2 kHz, and **5 bands** splits at 32 Hz, 80 Hz, 2 kHz,
and 8 kHz. There is no on-screen control for those frequencies.

### Routing pictures

The pictures on the **Routing** tab are computed from the settings. They are not measured from the
audio, and they leave saturation out. While saturation is on, an info icon at the right end of the
**Bands** row says so.

The first three follow one 100 ms hit, 6 dB over the ceiling:

- **The large picture** shows what the hit does across the spectrum and how long that lasts, above
  the bands that catch it. Each band shows the most it takes, and **Final stage** shows what is taken
  on top of the bands.
- **Style** shows how each style lets go after the hit, and how long each takes to come back to
  within 1 dB. If the algorithm is not one a style picks, it is added as its own curve.
- **Stereo** shows what the hit does to the stereo field and how the field opens again, with what
  Left and Right (or Mid and Side) lose.

The **Dither** picture is separate from the hit. It shows a tone fading from full scale through the
chosen dither, and the noise left at 16, 24, and 32 bits.

Drag the white point on the large picture to try the hit at another frequency, or the one on the
**Stereo** picture to move it between left and right. Each point also takes the keyboard: arrow keys
move it in small steps, Page Up and Page Down in large ones, and Home and End go to the ends. Moving
a point changes only the pictures, not the sound or the project.

## Monitoring controls

| Control | Range | Default | What it does |
|---|---|---|---|
| **Delta** | On / Off | Off | Difference between the delayed dry input and the complete Crust output — gain, saturation, limiting, dither, and the rest, not only the limiter's reduction. |
| **A=B** | On / Off | Off | See Gain and ceiling. |
| **Reset** | — | — | Clears the panel meter readouts. Live meters fill in again as soon as audio is passing. |
| **TP max** reset | — | — | The small button on the **TP max** heading. Clears the held true-peak reading in the limiter. Use this, not **Reset**, when **Clip** has latched. |

## Meters and readouts

| Readout | Shows |
|---|---|
| **Push** | Input **Gain**, in dB |
| **Shave** | Current gain reduction, in dB |
| **Target** | The Target row's LUFS, or **Custom** |
| **Penalty** | How far short-term loudness exceeds the Target, in dB |
| Waveform | Input, output, reduction, and the Target line when there is one |
| **ST** / **TP** (on Mission control) | Short-term LUFS and held true peak |
| **Output** Peak / **GR** | Pooled processed sample peak in dBFS and gain reduction |
| Loudness | Integrated LUFS against the Target, plus **ST**, **MOM**, and **LRA** |
| **TP max** | Held true-peak maximum, with **Clear** or **Clip** |

**TP Max** is the held true-peak maximum. **ST Live**, **MOM Live**, and **GR Live** show
the current short-term loudness, momentary loudness, and gain reduction. They change as audio
plays. **Integrated** and **LRA** are the live loudness values.

## Presets

Loading a factory preset replaces the whole patch, including algorithm, gain, ceiling, and
saturation.

## Automation and control

These panel controls have automation lanes for live playback. The lane uses the longer name where
the two differ:

| On the panel       | In automation lanes |
| ------------------ | ------------------- |
| **Gain**           | Gain                |
| **Ceiling**        | Ceiling             |
| **Attack**         | Attack              |
| **Attack Auto**    | Attack Auto         |
| **Release**        | Release             |
| **Release Auto**   | Release Auto        |
| **Link Trans**     | Link Trans          |
| **Link Rel**       | Link Rel            |
| Oversampling chips | Oversampling        |
| Saturation switch  | Sat On              |
| **Drive**          | Sat Drive           |
| **Mix**            | Sat Mix             |
| **Delta**          | Delta               |
| **HPF**            | SC HPF              |

Web Audio offline export does not apply Crust parameter automation from these lanes. Check the
rendered result.

**Lookahead** and **True peak** are available manually but do not have automation lanes because they
can change processing latency. **Target**, **Style**, **Algorithm**, saturation type, **A=B**,
**Wideband / 3 bands / 5 bands**,
**Stereo / Mid/Side**, **SC HPF** on/off, **Dither**, and bit depth do not appear as lanes.

Numeric control gestures create one undo entry when the settled value changes, including Gain,
Ceiling, timing, links, Drive, Mix, HPF, oversampling and bit depth. Immediate choices and switches,
including Auto, True peak, Style, Algorithm, routing and dither choices, are not individually
undoable. A factory preset load is a grouped undo/redo step that restores numeric settings and
preset name, and loudness target. A named Target sets Ceiling. When it changes Ceiling, only that
numeric change adds an undo entry. Custom leaves Ceiling unchanged. Numeric settings, the Target choice and factory
preset name persist in the project. Direct Target choice changes are not themselves undoable.

## See also

- [Gluten](./07-gluten.md) — compressor, the other dynamics device
- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
