# Grand Boule — Piano

Grand Boule is a physical-modeling acoustic grand piano: hammer-string impact, unison detuning,
soundboard radiation, sympathetic string resonance, lid and microphone perspective, historical
temperaments, and two-voicing morphing.

New devices open with **Piano** selected and **Strings** visible in the center display. Section
selection, **Strings** / **Spectrum** toggle, and **Per note** key selection belong to the open
panel and are not saved with the project.

**Type** Instrument · **Category** Piano · **Load from** Sidebar → Instruments → Grand Boule

## At a glance

- Three tabs: **Piano**, **Controller**, and **Per note**.
- The header holds the preset slot (previous/next arrows and **Presets** menu), engine status
  (**Engine idle** / **Engine ready**), **Panic**, and the three section tabs.
- **Piano** pairs **Voicing**, **Touch**, and **Pedals** on the left, the 88-key **Strings** /
  **Spectrum** display in the center, and **Tuning**, **Lid and microphone**, and **Mix** on the
  right.
- **Controller** calibrates MIDI velocity response and sustain pedal damper lift against live
  input.
- **Per note** inspects per-key partial structure and strike metrics across all 88 keys (its 8
  editing knobs are not active yet).

## First moves

1. Add Grand Boule from the Instruments sidebar to a MIDI track.
2. Play MIDI notes on the track, or click keys on the vertical 88-key keyboard in the center
   display to audition notes.
3. Choose a voicing under **Piano A** (or turn **Morph** on to blend **Piano A** and **Piano B**).
4. Shape **Lid**, **Microphone**, and **Mix** (**Board**, **Sympathetic**, **Master**).
5. Switch the center display to **Spectrum** to inspect track output, or open **Controller** to
   calibrate your keyboard velocity curve and sustain pedal.

## Header and tabs

The three tabs are **Piano**, **Controller**, and **Per note**. Section selection is not saved
with the project.

- **Presets:** Step through factory presets with the previous/next arrows, or open the **Presets**
  menu. When the preset-carried parameters diverge from every factory preset, the slot reads
  **Custom**.
- **Engine status:** Shows **Engine ready** while the piano engine is loaded, or **Engine idle**
  before it initializes.
- **Panic:** Immediately stops all sounding voices and clears held preview notes.

## Piano

### Center display (Strings and Spectrum)

Use the **Strings** / **Spectrum** toggle at the top of the center screen to switch views.

- **Strings:** Plots how long each of the 88 keys rings down to −60 dB (`0`, `5`, `10`, `15 s`),
  distinguishing held keys, sustain-lifted decay, and active notes, alongside felt damper positions.
  When the engine is ready and a note has been played, the **Last note** readout shows the note
  name, velocity, pitch in Hz, cent offset against equal tuning, unison string count, and ring
  times while held and after letting go.
- **Spectrum:** Plots a scrolling pitch-aligned spectrogram of the track output from A0 to C8 over
  the last 17 seconds (`Now` to `15 s ago`, `−100` to `−30 dB`) alongside the vertical 88-key
  keyboard with its felt damper strip. When **Spectrum** is visible, it taps a dedicated
  high-resolution 16,384-point FFT analyser; if no track analyser is attached, it displays
  `No track analyser is available`.
- **Keyboard preview:** Click and hold a key on the vertical 88-key keyboard in either view to
  audition it, or focus the keyboard slider and use Up/Down/Home/End with Space or Enter.

### Voicing

| Control     | Range / Options                                                   | Default            | What it does                                               |
| ----------- | ----------------------------------------------------------------- | ------------------ | ---------------------------------------------------------- |
| **Piano A** | **Balanced Grand · Mellow Grand · Clear Grand · Singing Grand**   | **Balanced Grand** | Primary piano voicing.                                     |
| **Piano B** | **Balanced Grand · Mellow Grand · Clear Grand · Singing Grand**   | **Clear Grand**    | Secondary voicing for morphing; dimmed while Morph is off. |
| **Morph**   | Off / On                                                          | Off                | Enables blending between **Piano A** and **Piano B**.      |
| **Morph**   | 0 to 100% (step 1%)                                               | 0%                 | Blend position from **Piano A** (0%) to **Piano B** (100%). |
| **Balance** | **A 100%** to **B 100%** (bipolar, step 0.01)                     | **Center**         | Biases the blend toward **Piano A** or **Piano B**.        |

While **Morph** is off, **Piano B** remains selectable (dimmed with tooltip `Morph is off.`), the
**Morph** and **Balance** knobs are disabled, and **Mix of A and B** reads `100%, 0%`.

### Touch

| Control   | Range                      | Default    | What it does                                               |
| --------- | -------------------------- | ---------- | ---------------------------------------------------------- |
| **Bite**  | 0 to 200% (step 1%)        | 100%       | Scales the attack precursor burst on note onset.           |
| **Curve** | 0.50 to 2.00 (step 0.05)   | 1.00       | Shapes velocity response (**Soft**, **Linear**, **Hard**). |

**Curve** reads **Soft** below `0.95`, **Linear** from `0.95` to `1.05`, and **Hard** above
`1.05` at rest, and shows its numeric value while dragging.

### Pedals

| Control       | Range                 | Default | What it does                                                  |
| ------------- | --------------------- | ------- | ------------------------------------------------------------- |
| **Sustain**   | 0 to 100% (step 1%)   | 0%      | Continuous sustain pedal position (CC64).                     |
| **Una corda** | Off / On              | Off     | Soft pedal (CC67); softens attack and reduces sympathetic send. |
| **Sostenuto** | Off / On              | Off     | Sostenuto pedal (CC66); holds notes already sounding.         |

The **Dampers** readout shows the percentage lifted (`0% lifted` to `100% lifted`) from
**Sustain** and the **Controller** tab's **Threshold**.

### Tuning

The **Tuning** screen plots every key's cent offset against equal temperament (`0 ct` line,
stretched-tuning curve, and A4 marker).

| Control         | Range                                                                             | Default   | What it does                                |
| --------------- | --------------------------------------------------------------------------------- | --------- | ------------------------------------------- |
| **Stretch**     | 0 to 200% (step 1%)                                                               | 100%      | Scales the Railsback stretched-tuning curve. |
| **Temperament** | **Equal · Werckmeister III · Kirnberger III · Vallotti · Young II · Meantone ¼**  | **Equal** | Selects the historical temperament.         |

The **Temperament** readout shows `No offsets` for **Equal**, or the minimum-to-maximum cent
offsets for the active temperament.

### Lid and microphone

| Control        | Range / Options               | Default        | What it does                                                               |
| -------------- | ----------------------------- | -------------- | -------------------------------------------------------------------------- |
| **Lid**        | 0 to 100% open (step 1%)      | 100% open      | Continuous lid opening; closing cuts highs, softens lows, and narrows width. |
| **Microphone** | **Close · Player · Room**     | **Player**     | Listening perspective.                                                     |

The **Above 2.5 kHz** readout reports the combined high-frequency attenuation in dB from **Lid**
and **Microphone**.

### Mix

| Control         | Range               | Default | What it does                                  |
| --------------- | ------------------- | ------- | --------------------------------------------- |
| **Board**       | 0 to 100% (step 1%) | 60%     | Send level into the soundboard body model.    |
| **Sympathetic** | 0 to 100% (step 1%) | 25%     | Send level into the sympathetic string bank.  |
| **Master**      | 0 to 100% (step 1%) | 10%     | Final output multiplier after radiation.      |

## Controller

**Controller** pairs two live diagnostic screens with MIDI calibration controls:

- **Velocity** screen: Plots played velocity (`1–127`) against velocity **Sent to the piano**,
  overlaid on a rolling histogram of the last 128 notes (`Play notes to calibrate` before any note
  arrives) and a crosshair on the latest note.
- **Pedal** screen: Plots damper lift (`0%` to `100%`) across sustain pedal travel (`0%` to
  `100%`), showing the current **Threshold** and live pedal position.

| Group             | Control            | Range                    | Default  | What it does                                              |
| ----------------- | ------------------ | ------------------------ | -------- | --------------------------------------------------------- |
| **Velocity**      | **Velocity curve** | 0.50 to 2.00 (step 0.05) | 1.00     | Input velocity exponent (**Soft** / **Linear** / **Hard**). |
| **Velocity**      | **Floor**          | 0 to 50% (step 1%)       | 0%       | Minimum velocity output sent to the piano.                |
| **Velocity**      | **Ceiling**        | 50 to 100% (step 1%)     | 100%     | Maximum velocity output sent to the piano.                |
| **Sustain pedal** | **Threshold**      | 0 to 50% (step 1%)       | 15%      | Pedal position where dampers start lifting.               |
| **Sustain pedal** | **Smoothing**      | 0 to 50 ms (step 1 ms)   | 5 ms     | CC smoothing window.                                      |
| **Action**        | **Reset defaults** | Button                   | —        | Resets all five calibration knobs and clears note history. |

Beside the knobs, **Last note** displays the latest sent MIDI velocity (`—` / `No note yet` when
empty) and its percentage of range, and **Dampers** displays the lifted percentage and current
pedal travel (`Pedal at N%`).

## Per note

> [!WARNING]
> **Not yet active.** All 8 per-note knobs and **Reset key** are disabled because the piano
> engine does not use per-note settings yet. Selecting keys and inspecting the **As built**
> partial map and **Result** metrics still work.

Click any key on the 88-key **All keys** partial map, step with **Key below** / **Key above**,
or focus the **Selected key** slider and press Left/Right/Home/End to inspect that key's
**As built** partials and strike **Result** metrics (**Felt on the string**, **Weakest partial**,
**Partial 10, sharp by**, **Loudness**, **Rings after letting go**).

| Group       | Control         | Range                    | Default | Notes                                                  |
| ----------- | --------------- | ------------------------ | ------- | ------------------------------------------------------ |
| **Hammer**  | **Hardness**    | 0.50 to 2.00× (step 0.01) | 1.00×   | Disabled until per-note engine support is enabled.     |
| **Hammer**  | **Mass**        | 0.50 to 2.00× (step 0.01) | 1.00×   | Disabled until per-note engine support is enabled.     |
| **Hammer**  | **Strike**      | 0.50 to 1.50× (step 0.01) | 1.00×   | Disabled until per-note engine support is enabled.     |
| **String**  | **Stiffness**   | 0.50 to 2.00× (step 0.01) | 1.00×   | Disabled until per-note engine support is enabled.     |
| **String**  | **Brightness**  | 0.50 to 2.00× (step 0.01) | 1.00×   | Disabled until per-note engine support is enabled.     |
| **Ringing** | **Damper**      | 0.50 to 2.00× (step 0.01) | 1.00×   | Disabled; keys above C7 have no damper.                |
| **Ringing** | **Sympathetic** | 0.00 to 2.00× (step 0.01) | 1.00×   | Disabled until per-note engine support is enabled.     |
| **Ringing** | **Bridge**      | 0.00 to 2.00× (step 0.01) | 1.00×   | Disabled until per-note engine support is enabled.     |

## Meters and readouts

| Readout                       | Shows                                                                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------- |
| **Engine idle / Engine ready** | Whether the Grand Boule audio engine node is loaded and ready                           |
| **Mix of A and B**            | Effective percentage split between **Piano A** and **Piano B**                           |
| **Dampers**                   | Damper lift percentage (`0–100%`) derived from **Sustain** and **Threshold**             |
| **Temperament**               | `No offsets` for **Equal**, or min-to-max cent offsets of the active temperament         |
| **Above 2.5 kHz**             | Combined high-frequency attenuation in dB from **Lid** and **Microphone**                  |
| **Last note** (Strings)       | Note name, velocity, Hz, cents vs. equal, string count, and held/released ring times     |
| **Last note** (Controller)    | Most recent velocity sent to the piano (`1–127`, or `—`) and percentage of range         |
| **Result** (Per note)         | **As built** contact time, weakest partial, 10th-partial sharpness, loudness, and ring time |

## Presets

Grand Boule ships with three factory presets:

- **Classic Miche** — Balanced concert grand tone, neutral hammer, moderate stereo.
- **Warm Crumb** — Softer hammers, tilted dark, suited to ballad and solo recordings.
- **Bright Crust** — Harder hammers, tilted bright, suited to pop and rock tracking.

A preset carries four voicing parameters: **Curve** (`velocityCurve`) plus internal hammer
hardness, stereo width, and tone tilt values that do not have separate panel knobs. The preset
slot matches those four values against the factory presets and displays **Custom** whenever they
differ from every factory preset.

## Automation and control

These panel controls are registered device parameters with automation lanes (saved with the
project, undoable):

| On the panel   | In automation lanes | Range          | Default   |
| -------------- | ------------------- | -------------- | --------- |
| **Master**     | Master              | 0 to 100%      | 10%       |
| **Board**      | Soundboard          | 0 to 100%      | 60%       |
| **Sympathetic**| Sympathetic         | 0 to 100%      | 25%       |
| **Lid**        | Lid Position        | 0 to 100% open | 100% open |
| **Microphone** | Microphone Position | Close / Player / Room | Player |

These controls are saved in the device state chunk with the project (undoable, no automation
lanes):

- **Piano A**, **Piano B**, **Morph** toggle, **Morph**, and **Balance**
- **Temperament**
- **Curve** (and the preset-carried hammer hardness, stereo width, and tone tilt values)

These controls belong to the open session and are not saved as project parameters:

- **Bite** (`0–200%`, default `100%`) and **Stretch** (`0–200%`, default `100%`)
- **Sustain** (`0–100%`, default `0%`), **Una corda** (default Off), and **Sostenuto** (default Off)
- **Controller** calibration: **Velocity curve** (`0.50–2.00`, default `1.00`), **Floor**
  (`0–50%`, default `0%`), **Ceiling** (`50–100%`, default `100%`), **Threshold** (`0–50%`,
  default `15%`), and **Smoothing** (`0–50 ms`, default `5 ms`)
- Tab selection (**Piano** / **Controller** / **Per note**), **Strings** / **Spectrum** toggle,
  and **Per note** key selection

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
