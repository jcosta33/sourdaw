# Scoring — Tuner

Scoring is a tuner. Add it to a track and play or sing through it. By default it passes the
audio through while measuring pitch.

The panel is labelled **Scoring tuner panel**; its device window is titled **Scoring**. A fresh
panel opens on **Needle**.

**Type** Audio effect · **Category** Tuner · **Load from** Sidebar → Effects → Scoring

## At a glance

- **Needle** and **Strobe** displays for the main pitch read, plus **Poly** for six guitar strings.
- **Concert A** sets the reference, 400 to 490 Hz.
- Note, cents, detected pitch, and tracker confidence in the header.
- A **Temperament** card for importing `.scl` and `.tun` tuning scales.

## First moves

1. Add Scoring to the track you are tuning and play a note through it.
2. Leave the display mode on **Needle** unless you want **Strobe**.
3. Watch the note and cents readout. Green is within ±2 cents of the note; yellow is within
   ±10 cents; red is further out.
4. Turn **Concert A** only if you are not tuning to 440 Hz.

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

## Display and pitch history

The **Display mode** group in the header has three buttons: **Needle**, **Strobe**, and **Poly**.
They change the tuner readout. **Needle** and **Strobe** draw the main pitch; **Poly** shows
per-string cents. They do not bypass the tuner. The choice is this session only — it is not stored
in the project.

| Mode       | Detail              | What you get                                      |
| ---------- | ------------------- | ------------------------------------------------- |
| **Needle** | Classic center read | A needle around 0 cents. Default.                 |
| **Strobe** | Motion lock         | Bars that drift until the pitch sits on the note. |
| **Poly**   | String spread       | Six guitar-string rows. See the warning below.    |

Below the pitch display is the **Pitch history** card, which plots cents over time.

> [!WARNING]
> **Native limitation.** With the browser audio engine, **Poly** lists **E2**, **A2**, **D3**, **G3**,
> **B3**, and **E4**, and shows each sounding string's cents offset; a silent string stays a dash.
> The native audio engine publishes no per-string telemetry, so all six rows remain dashes there.
> **Needle** and **Strobe** still follow the note.

## Concert A

| Control       | Range         | Default | What it does                                      |
| ------------- | ------------- | ------- | ------------------------------------------------- |
| **Concert A** | 400 to 490 Hz | 440 Hz  | The A the cents and note names are measured from. |

The knob snaps to whole hertz. The value is printed beside the knob.

## Header readouts

The header prints the pitch readout next to the display mode and **Concert A** controls. When the
reading is inactive it reads **Waiting for pitch**; when input is active but the pitch is not
reliable it reads **Pitch uncertain**. While the pitch is reliable it shows the detected note name
and octave (for example **A4**) with the cents offset to one decimal. Note and cents turn green
within ±2 cents, yellow within ±10 cents, and red beyond that, matching **Guide**.

| Readout            | Shows                                                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| **Note and cents** | Detected name, large, with the octave and the offset to one decimal. Replaced by the status message when the pitch is not reliable. |
| **Pitch**          | Detected frequency, to one decimal, in Hz. **—** when the pitch is not reliable.                                                    |
| **Confidence**     | How sure the tracker is, 0 to 100%. Still reads a percentage when there is no pitch.                                                |

## Temperament

The **Temperament** card shows the active scale name — **12-TET (Standard)** until one is
imported — and a badge that reads **Standard** or **Microtonal**. **Import Scale (.scl, .tun)**
opens a file picker for a Scala `.scl` or AnaMark `.tun` file. A successful import loads the scale
into the scoring engine and updates the name on the card; an unreadable or unrepresentable file
shows an error under the button.

## Guide

| Row             | Meaning                      |
| --------------- | ---------------------------- |
| **Tight zone**  | ±2c — the green band         |
| **Usable zone** | ±10c — still yellow, not red |

## Presets

Scoring has no factory-preset list on this panel.

## Automation and control

**Concert A** saves with the project. It does not appear as an automation lane.

**Needle** / **Strobe** / **Poly** do not save with the project.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
