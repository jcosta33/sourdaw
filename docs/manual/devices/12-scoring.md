# Scoring — Tuner

Scoring is a tuner. Add it to a track and play or sing through it. By default it passes the
audio through while measuring pitch.

The panel is labelled **Scoring tuner panel**; its device window is titled **Scoring**. A fresh
panel opens on **Needle**.

**Type** Audio effect · **Category** Tuner · **Load from** Sidebar → Effects → Scoring

## At a glance

- A single half-circle dial shared by **Needle**, **Strobe**, and **Poly**.
- Center dome readouts for note and octave, signed cents offset, detected and target frequencies in
  Hz, and tracker confidence.
- **Concert A** knob (400 to 490 Hz) and **Guide** legend in the left corner.
- **Temperament** control in the right corner for importing `.scl` and `.tun` scales.

## First moves

1. Add Scoring to the track you are tuning and play a note through it.
2. Leave the display mode on **Needle**, or switch to **Strobe** or **Poly** from the header tabs.
3. Watch the center dome and dial. Green is within ±2 cents of the note; amber is within ±10 cents;
   red is further out.
4. Turn **Concert A** only if you are not tuning to 440 Hz.

## Header

The header carries the **Scoring** title, the live status (**Tracking** when a reliable pitch is
present, **Waiting for pitch** otherwise), the **Needle** / **Strobe** / **Poly** display mode tabs,
and the Close button. Display mode applies to this session only — it is not saved with the project.

## Dial and display modes

| Mode       | What you see                                                                          |
| ---------- | ------------------------------------------------------------------------------------- |
| **Needle** | Real-time needle plus a 5-second pitch history line moving inward from rim to hub.    |
| **Strobe** | Three concentric strobe rings (12, 24, and 48 bars) around the inner 5-second history. |
| **Poly**   | Six concentric guitar-string rings (**E2** outside to **E4** inside), no history line. |

All three modes share the **Flat** / **Sharp** scale (−50 to +50 cents) and the **Tight zone**
(±2 ct) and **Usable zone** (±10 ct) wedges.

- **Needle:** The needle angle shows the live offset. The history line travels inward over 5
  seconds from the outer field toward the center hub, breaking cleanly across pauses instead of
  bridging silence, with thickness reflecting tracker confidence.
- **Strobe:** The outer bars drift right when sharp, drift left when flat, and turn green when
  locked within ±2 cents. When **Reduce motion** is enabled in your system preferences, the bars
  stand still and their colour indicates lock.
- **Poly:** Each ring corresponds to an open guitar string (**E2**, **A2**, **D3**, **G3**, **B3**,
  **E4** from outside to inside), with string names along the bottom-left and cents readouts along
  the bottom-right. Unread or silent strings show an en dash (`–`). Active strings draw a radial
  needle piece coloured by zone and scaled in thickness by confidence; offsets beyond ±50 cents clamp
  the needle piece at the scale limit while the number shows the true offset. While waiting, the
  center dome reads **Strum all open strings**.

> [!WARNING]
> **Limited coverage.** With the browser audio engine, **Poly** tracks all six strings live. The
> desktop native engine publishes no per-string telemetry, so all six rings remain at `–` and the
> center dome reads **No string readings from this engine** even while monophonic pitch is tracked;
> **Needle** and **Strobe** still follow the main pitch.

## Center dome readouts

| State                  | Shows                                                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Tracking**           | Large note name and octave, signed cents offset (coloured by zone), detected Hz alongside `target` Hz, and Confidence %. |
| **Waiting for pitch**  | **Waiting for pitch** (or **Strum all open strings** / **No string readings from this engine** in **Poly**) and Confidence %. |

## Concert A and Guide

| Control       | Range         | Default | What it does                                      |
| ------------- | ------------- | ------- | ------------------------------------------------- |
| **Concert A** | 400 to 490 Hz | 440 Hz  | The A the cents and note names are measured from. |

The **Concert A** knob in the left corner snaps to whole hertz, with its value printed beside the
knob and its arc anchored at 440 Hz. Below it sits the **Guide** legend:

| Row             | Meaning                       |
| --------------- | ----------------------------- |
| **Tight zone**  | ±2 ct — green band            |
| **Usable zone** | ±10 ct — amber band           |

## Temperament

The right corner displays the active scale name — **12-TET** by default — and an **Import scale**
button that opens a file picker for Scala `.scl` or AnaMark `.tun` files. A successful import loads
the scale into the scoring engine and updates the name; an unreadable or unrepresentable file shows
an error message below the button in place of the `.scl or .tun` hint.

## Reference tone and output mute

Click Scoring in the mixer device chain to open its parameter inspector. **Reference Tone** and
**Mute Output** are independent controls there.

| Reference Tone | Mute Output | Output                                    |
| -------------- | ----------- | ----------------------------------------- |
| Off            | Off         | Dry signal, the default                   |
| On             | Off         | Dry signal plus the reference tone        |
| Off            | On          | Silence while pitch measurement continues |
| On             | On          | Reference tone only                       |

In a fresh instance the tone starts at 440 Hz. It follows the nearest detected note on the
**Concert A** pitch grid after a valid pitch is detected, even if **Reference Tone** was off at
detection. Turn **Reference Tone** off and **Mute Output** off before normal recording, playback
or export to avoid adding the tone or removing the dry signal. The tone fades out over a short ramp.
With connected silent input, the enabled tone keeps its last target after pitch tracking stops.

## Presets

Scoring has no factory-preset list on this panel.

## Automation and control

**Concert A** saves with the project. It does not appear as an automation lane.

**Needle** / **Strobe** / **Poly** do not save with the project.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
