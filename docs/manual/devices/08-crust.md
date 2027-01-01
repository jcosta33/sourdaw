# Crust — Limiter

Crust is a limiter for controlling peaks on a track or bus. True peak mode uses inter-sample peak
detection. A saturation stage sits in front of the limiter and is off until you turn it on.

**Type** Audio effect · **Category** Limiter · **Load from** Sidebar → Effects → Crust

## At a glance

- Eight limiter algorithms and three starting styles.
- A **Target** menu that writes a ceiling for streaming, broadcast, and music delivery.
- A **Push** fader for input gain and a **Ceiling** fader for the output, in dBTP.
- Optional saturation, multi-band limiting, mid-side, dither, and delta monitoring.
- A level screen of the last four seconds, loudness bars (momentary, short-term, integrated),
  loudness range, and a held true-peak reading.

## First moves

1. Add Crust to a track or bus and play material through it.
2. Pick a **Target**, or leave the default **Spotify / Apple Music** reading and set **Ceiling** by
   hand.
3. Raise **Push** until **Shaved off** shows a few dB on the loudest hits. The ceiling is the stop,
   not the gain.
4. Turn on **True peak** if it is off — it is on by default — to use inter-sample peak detection.
5. Compare with **A=B** if you have raised **Push** and want to hear the limiting without the extra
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
| Custom | **Custom…** | none | unchanged |

The chosen row's loudness is marked across the loudness bars, and **Over target** shows how far
short-term loudness stands above it. **Custom…** has no loudness goal: nothing is marked and
**Over target** shows a dash.

## Push and ceiling

| Control       | Range        | Default   | What it does                                                                                                                                                              |
| ------------- | ------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Push**      | 0 to +18 dB  | 0 dB      | Input gain. Drag the fader to move the level from where it stands; hold Ctrl or Cmd for a finer drag. Double-click the cap to type a value.                               |
| **Ceiling**   | −6 to 0 dBTP | −0.3 dBTP | The output ceiling. Drag its fader as you do **Push**, or type over the value under **Ceiling**. Press Enter or move focus away to apply what you typed. Escape cancels it. |
| **True peak** | On / Off     | On        | Uses inter-sample peak detection.                                                                                                                                         |

**Reset peak** clears the held true-peak reading, in the panel and in the limiter, along with the
other meter readings. Live readings return as soon as audio is passing.

**A=B** removes the **Push** gain at the output so you can hear the limiting without the extra level.
It is off by default.

## Algorithm

The list offers **Transparent** (the default), **Punchy**, **Dynamic**, **Allround**,
**Aggressive**, **Bus**, **Safe**, and **Wall**, which the **Loud** style selects. Each row draws the
gain reduction that algorithm would apply to one short 6 dB hit, over half a second. The drawings
follow **Lookahead**, **Attack**, **Release**, and **True peak**.

## Timing

| Control        | Range        | Default | What it does                                                                                                                                                                          |
| -------------- | ------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Lookahead**  | 0 to 10 ms   | 2 ms    | Extra delay for the main limiter so reduction can start before the peak. At 0 ms that adjustable look-ahead is off. **True peak** still adds its own fixed look-ahead while it is on. |
| **Attack**     | 0 to 100 ms  | Auto    | How quickly reduction engages. The **Auto** key above the knob is on by default; while it is on, the knob is dimmed and the algorithm sets the time. Manual changes use 0.5 ms steps. |
| **Release**    | 0 to 1000 ms | Auto    | How quickly reduction lets go. Its **Auto** key is on by default. Manual changes use 5 ms steps. Release also stays automatic while the knob is at 0 ms, even if Auto is off.         |

Turn Auto off, then move the knob, when you want a fixed time. On **Attack**, 0 ms with Auto off is
a real zero, not Auto. On **Release**, the knob then reads **Auto (0 ms)**.

## Detector

| Control | Range | Default | What it does |
|---|---|---|---|
| **High-pass** | On / Off | Off | High-pass on the detector so low end drives the limiter less. |
| **Frequency** | 20 to 200 Hz | 60 Hz | Detector cutoff. Dimmed while **High-pass** is off. |
| **Link transients** | 0 to 100% | 100% | How much the two channels share transient reduction. |
| **Link release** | 0 to 100% | 100% | How much the two channels share release. |

Click the value under either link knob to type a whole number.

## Saturation

Off by default. While the **Saturation** key is off, the type keys, **Drive**, and **Mix** are dimmed
and take no input. The stage leaves the signal unchanged until it is on and **Mix** is above 0%.

| Control | Range | Default | What it does |
|---|---|---|---|
| **Saturation** | On / Off | Off | Enables the saturator in front of the limiter. |
| **Soft · Hard · Tape · Tube · Fold** | those five | **Soft** | Saturation type. |
| **Drive** | 0 to +18 dB | 0 dB | How hard the saturator is hit. |
| **Mix** | 0 to 100% | 0% | Blend of saturated and clean signal into the limiter. |
| **Oversampling** | Off · 2× · 4× · 8× · 16× · 32× | **4×** | Oversamples the saturator only. **Off** is 1×. Dimmed while the stage leaves the signal unchanged, but you can still choose a factor. |

The square curve beside these controls plots level in against level out for the current type,
**Drive**, and **Mix**, over a dotted line for no change.

## Multi-band, stereo, and dither

The **Bands**, **Style**, **Stereo**, and **Dither** keys are on the **Routing** tab.

| Control | Range | Default | What it does |
|---|---|---|---|
| **Wideband · 3 bands · 5 bands** | those three | **Wideband** | Wideband, three-band, or five-band limiting. |
| **Stereo · Mid/Side** | those two | **Stereo** | Ordinary stereo, or mid-side. |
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

Drag the point on the large picture to try the hit at another frequency, or the one on the
**Stereo** picture to move it between left and right. Each point also takes the keyboard: arrow keys
move it in small steps, Page Up and Page Down in large ones, and Home and End go to the ends. Moving
a point changes only the pictures, not the sound or the project.

## Monitoring controls

| Control | Range | Default | What it does |
|---|---|---|---|
| **Delta** | On / Off | Off | Difference between the delayed dry input and the complete Crust output — gain, saturation, limiting, dither, and the rest, not only the limiter's reduction. |
| **A=B** | On / Off | Off | See Push and ceiling. |

## Level screen and loudness

The screen under the faders shows the output level over the last four seconds, newest at the top,
against the **Ceiling**. What was shaved off shows in amber past the end of each row. A moment with
no reading stays empty. With **Delta** on, the rows leave out the output level and keep only what was
shaved off; the ceiling line, loudness bars, and readouts stay. With **A=B** on, each row still
includes the **Push** gain, so it is read against the ceiling.

Under it, the **Momentary**, **Short-term**, and **Integrated** bars give loudness in LUFS on the
same scale. The part of a bar past the Target is amber.

| Readout            | Shows                                                                 |
| ------------------ | --------------------------------------------------------------------- |
| **Over target**    | How far short-term loudness stands above the Target, in dB            |
| **Loudness range** | Loudness range (LRA), in LU                                           |
| **Shaved off**     | The deepest gain reduction in the last second, in dB                  |
| **True peak**      | The held true-peak maximum, in dBTP. Amber when the ceiling is passed |

While Crust is bypassed, or has no meter reading to show, the screen moves on empty and the readouts
show no reading.

## Presets

Loading a factory preset replaces the whole patch, including algorithm, **Push**, ceiling, and
saturation.

## Automation and control

These panel controls have automation lanes for live playback. A lane's name can differ from the one
on the panel:

| On the panel                    | In automation lanes |
| ------------------------------- | ------------------- |
| **Push**                        | Gain                |
| **Ceiling**                     | Ceiling             |
| **Attack**                      | Attack              |
| **Auto** key above **Attack**   | Attack Auto         |
| **Release**                     | Release             |
| **Auto** key above **Release**  | Release Auto        |
| **Link transients**             | Link Trans          |
| **Link release**                | Link Rel            |
| **Oversampling**                | Oversampling        |
| **Saturation**                  | Sat On              |
| **Drive**                       | Sat Drive           |
| **Mix**                         | Sat Mix             |
| **Delta**                       | Delta               |
| **Frequency** (under Detector)  | SC HPF              |

Web Audio offline export does not apply Crust parameter automation from these lanes. Check the
rendered result.

**Lookahead** and **True peak** are available manually but do not have automation lanes because they
can change processing latency. **Target**, **Style**, **Algorithm**, saturation type, **A=B**,
**Wideband / 3 bands / 5 bands**,
**Stereo / Mid/Side**, **High-pass** on/off, **Dither**, and bit depth do not appear as lanes.

Numeric control gestures create one undo entry when the settled value changes, including Push,
Ceiling, timing, links, Drive, Mix, Frequency, oversampling and bit depth. Each switch and choice on
both tabs — including Auto, True peak, High-pass, Saturation, saturation type, Delta, A=B,
Algorithm, Style, Bands, Stereo, and Dither — creates one undo entry when it changes, and choosing
a Style updates its matching Algorithm in the same undo step. A factory preset load is a grouped
undo/redo step that restores numeric settings and preset name, and loudness target. A named Target
sets Ceiling. When it changes Ceiling, only that numeric change adds an undo entry. Custom leaves
Ceiling unchanged. Numeric settings, the Target choice and factory preset name persist in the
project. Direct Target choice changes are not themselves undoable.

## See also

- [Gluten](./07-gluten.md) — compressor, the other dynamics device
- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
