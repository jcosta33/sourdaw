# Levain — Orchestra

Levain is a sampled orchestra instrument. It sits on a MIDI track, plays a chosen instrument from
disk, and mixes the microphone positions available in the loaded bank.

**Type** Instrument · **Category** Orchestra · **Load from** Sidebar → Instruments → Levain

The Instruments card reads **Sample playback · Legato · Expression · Multi-mic**.

The window's title row shows the instrument between **Previous instrument** and
**Next instrument**, the **Instruments** key, and the **Stage** and **Playing** tabs. The two step
keys walk the instruments with samples in list order and wrap at both ends.

Both tabs report sample and engine status: in the hall's top right corner on **Stage**, and in a row
above **Playing** that stays put while the tab scrolls. **Stage** shows the hall with
**Articulations** and **Legato** beside it (under it in a narrow window), then the eight performance
knobs, **Mics**, and **Output**. **Playing** shows **Expression**, **Humanize**, **Release tails**,
and **Dynamic tails**. The pressed articulation is the patch selection. It does not indicate which
articulation is currently sounding.

Each Levain on a track keeps its own instrument, knobs, and sound. A second Levain is not a second
view of the first.

<!-- ac: SPEC-levain-multi-instance/AC-005, SPEC-levain-multi-instance/AC-011, SPEC-orchestra-daw-integration/AC-001 -->

## At a glance

- Choose an instrument from **Instruments** or with the step keys, then select a technique in
  **Articulations**.
- The eight performance knobs are on the **Stage** tab.
- MIDI **CC1** is dynamics, **CC11** is expression, **CC2** is vibrato. The **Dynamics**,
  **Expression**, and **Vibrato** handles send those.
- **Find an instrument** and the family keys (**All**, **Strings**, **Brass**, **Woodwinds**,
  **Percussion**) stay with this session.

## First moves

1. Add Levain from the Instruments sidebar. It opens on **Solo Violin**.
2. Wait until the status reads **Samples ready**, with no **Engine loading** beside it.
3. Play MIDI on that track.
4. Open **Instruments** and choose **Cellos** (or another instrument), then play again.

<!-- ac: SPEC-levain-multi-instance/AC-004, SPEC-levain-multi-instance/AC-009 -->

## Instruments

The **Instruments** key opens the list, which stays open after a choice. Search placeholder
**Find an instrument**. Family keys are **All**, **Strings**, **Brass**, **Woodwinds**,
**Percussion**. Only instruments with samples appear.

| Family         | Sections                                                            |
| -------------- | ------------------------------------------------------------------- |
| **Strings**    | **Solo Violin**, **Violins II**, **Violas**, **Cellos**, **Basses** |
| **Brass**      | **Trumpets**, **Horns**, **Trombones**, **Tuba**                    |
| **Woodwinds**  | **Flutes**, **Piccolo**, **Oboes**, **Clarinets**, **Bassoons**     |
| **Percussion** | **Timpani**, **Glockenspiel**, **Marimba**                          |

The default instrument is **Solo Violin**, and the editor opens on **Stage**. A fresh Levain has not loaded samples yet. The status reads **No bank** before loading, **Samples** with a percentage while loading, **Samples ready** when loaded, or **Samples failed** with the failure text. **Engine loading** shows until the engine is ready.

## The hall

The hall on **Stage** pictures the loaded bank as a concert hall, where **Each seat is one
recording**. Keys run from low on the left to high on the right. Each block of arcs is an
articulation, and inside a block the softer layers sit in front of the louder ones.

The lit block is what plays. While another instrument loads, the hall keeps picturing the bank that
still sounds, under its own names, until the new one takes over. The light on the lit seats follows
**Dynamics**. The middle names the chosen articulation and counts its recordings. When the bank has
none for it, the **Long** block is lit and the middle reads **Plays the Long recordings**. Point at a
seat to read its keys, loudness, and take.

The lit block is coral. A resting block is coloured by how it is played: held notes (**Long**,
**Tremolo**, trills, **Legato** and the other sustained ones) sage, short strokes coral, and
**Pizzicato** amber. The knobs under **Legato** light their arcs in the sage of held notes.

Click a block to choose its articulation, the same choice as in **Articulations**. With the
keyboard, choose from **Articulations**.

With no bank sounding yet, seats fill from the lowest key as one loads. A failed load shows its
text in the middle of the hall, and with no bank the hall reads **No recordings loaded**. A narrow
hall names only the lit block.

An export or a freeze loads its own copy of the bank. If that fails, the status reads **Last
render: samples failed**, the failure text follows **Last render:** under the hall, and the middle
still names the chosen articulation, because the bank you hear is fine. The notice waits while a
bank loads, gives way to a failed load, and stays until a later export or freeze loads its samples.

## Articulations

Choose a technique in **Articulations** on **Stage**. It shows the enabled patch choices, and a
saved technique the instrument does not offer is named above them as unavailable. Playable
recordings depend on the loaded bank. The note beside a technique is its keyswitch when one is
assigned.

<!-- ac: SPEC-orchestra-progressive-disclosure-ux/AC-005 -->

Strings (including **Solo Violin**) start on **Long**, keyswitch **C1**.

| Name             | Keyswitch |
| ---------------- | --------- |
| **Long**         | C1        |
| **Long (nv)**    | C#1       |
| **Tremolo**      | D1        |
| **Trill (half)** | D#1       |
| **Spiccato**     | E1        |
| **Staccato**     | F1        |
| **Pizzicato**    | F#1       |
| **Legato**       | G1        |
| **Portamento**   | G#1       |
| **Con sordino**  | A1        |
| **Flautando**    | A#1       |
| **Col legno**    | B1        |

Brass starts **Long**, **Long (nv)**, **Staccato**, **Marcato**, **Sforzando**, **Legato**,
**Flutter**, **Muted** from **C1**. Woodwinds start **Long**, **Staccato**, **Legato**,
**Trill (half)**, **Flutter** from **C1**. Percussion is a single **Hit** with no keyswitch.

A technique the loaded bank has no zones for plays its **Sustain** layer. **Legato** also needs
recorded transition samples: the shipped banks carry none, so overlapping notes use the engine's
synthetic glide on the Sustain layer.

## Expression

Section **Expression** on **Playing**. Curve chips **Linear**, **S-Curve**,
**Logarithmic**. Default **S-Curve**.

The picture is labelled **CC1 → Dynamics**, with **pp** **p** **mp** **mf** **f** **ff**, and the
crossfade time as `Nms xfade`.

| Control       | Range         | Default | What it does                                        |
| ------------- | ------------- | ------- | --------------------------------------------------- |
| **Xfade**     | 20 to 300 ms  | 100 ms  | How long a CC1 move takes to change dynamic layer   |
| **Vib Depth** | 0 to 50 ct    | 40 ct   | Maximum vibrato depth                               |
| **Rate Min**  | 2.0 to 7.0 Hz | 4.0 Hz  | Slowest vibrato rate. Cannot go above **Rate Max**. |
| **Rate Max**  | 2.0 to 9.0 Hz | 7.0 Hz  | Fastest vibrato rate. Cannot go below **Rate Min**. |
| **Onset**     | 0 to 500 ms   | 200 ms  | Delay before vibrato starts on a new note           |

> [!WARNING]
> **Not yet active.** **Linear**, **S-Curve**, and **Logarithmic** redraw the picture. Playback stays
> on **S-Curve**. The chips stay with this session.
> [#2418](https://github.com/jcosta33/sourdaw/issues/2418)

## Legato

Section **Legato** on **Stage**. Toggle **Legato On** / **Legato Off**, default **On**, and toggle
**Adaptive On** / **Adaptive Off**, default **On**. The picture marks **Fast**, **Medium**, and
**Slow**.

| Control       | Range         | Default | What it does                                        |
| ------------- | ------------- | ------- | --------------------------------------------------- |
| **Slow**      | 150 to 500 ms | 300 ms  | Notes held longer than this use the slow transition |
| **Fast**      | 30 to 200 ms  | 100 ms  | Notes closer than this use the fast transition      |
| **Porto Vel** | 0 to 127      | 64      | Velocity at and above this can portamento           |

> [!WARNING]
> **Not yet active.** **Adaptive Off** remembers the click. Transition timing still follows the
> adaptive engine whenever **Legato** is **On**.
> [#2419](https://github.com/jcosta33/sourdaw/issues/2419)

## Humanize

Section **Humanize** on **Playing**.

| Control      | Range        | Default | What it does                    |
| ------------ | ------------ | ------- | ------------------------------- |
| **Humanize** | 0 to 100%    | 50%     | How much the detail knobs apply |
| **Timing**   | ±0 to ±25 ms | ±15 ms  | Start-time scatter              |
| **Tuning**   | ±0 to ±10 ct | ±5 ct   | Pitch scatter                   |
| **Dynamic**  | ±0 to ±15%   | ±8%     | Level scatter                   |
| **Vib Var**  | ±0 to ±30%   | ±15%    | Vibrato scatter                 |

## Mics

The **Mics** section on **Stage** shows only positions present in the loaded bank. The shipped banks provide
**Close**. Each visible position has an on/off control, level from silence to unity (0 dB), and pan
from −1 to +1. Selecting a position updates the selected-name readout. **Space** is unavailable
when the loaded bank has no Room position.

## Handles

Eight knobs, 0 to 1. Every handle double-clicks to 0.50. A fresh patch is **Dynamics** 0.50,
**Expression** 1.00, **Vibrato** 0.00, and the rest 0.50.

**Dynamics**, **Expression**, **Vibrato**, **Tightness**, **Space**, **Tone**, **Attack**,
**Release**.

| Handle         | Default | What it does                             |
| -------------- | ------- | ---------------------------------------- |
| **Dynamics**   | 0.50    | Sends MIDI CC1                           |
| **Expression** | 1.00    | Sends MIDI CC11                          |
| **Vibrato**    | 0.00    | Sends MIDI CC2                           |
| **Tightness**  | 0.50    | Inverse of humanize amount at the engine |
| **Space**      | 0.50    | Close vs Room mix at the engine          |
| **Tone**       | 0.50    | Brightness                               |
| **Attack**     | 0.50    | Envelope attack scale                    |
| **Release**    | 0.50    | Envelope release scale                   |

The handle position stays with this session. It does not rewrite **Humanize** or **Mics**, so those
faders can disagree with the last **Tightness** or **Space** move until you turn the granular
control again.

<!-- ac: SPEC-orchestra-progressive-disclosure-ux/AC-004 -->

## Output

**Master** is in **Output** on **Stage**. **Release tails** and **Dynamic tails** are on **Playing**.

| Control           | Range     | Default | What it does              |
| ----------------- | --------- | ------- | ------------------------- |
| **Master**        | 0 to 200% | 80%     | Output level              |
| **Release tails** | Off / On  | On      | Release samples           |
| **Dynamic tails** | Off / On  | On      | Scale tails with dynamics |

> [!WARNING]
> **Not yet active.** **Release tails** and **Dynamic tails** remember the click. Note-off tails do
> not follow them.
> [#2420](https://github.com/jcosta33/sourdaw/issues/2420)

## Status and articulation

The title row reports the instrument. Sample and engine loading status is in the hall on **Stage** and
above the scrolling content on **Playing**. **Stage** reports the selected patch articulation in
**Articulations**.

## Presets

Levain has no factory-preset drawer on this panel. Instrument, current articulation, Expression knobs,
Legato knobs, Humanize knobs, Mics, and Output **Master** save with the project, per Levain.

**Handles**, **Find an instrument**, the family keys, and the **Linear** / **S-Curve** / **Logarithmic**
chips stay with this session.

<!-- ac: SPEC-levain-multi-instance/AC-010 -->

## Automation and control

**Master**, **Humanize**, **Vibrato**, and **Legato** appear as automation lanes.

**Master**, **Humanize**, and **Legato** follow the **Output** **Master** knob, the **Humanize**
**Humanize** knob, and **Legato On** / **Off**.

**Vibrato** is 0 to 1 and drives vibrato depth as a CC-style amount. It is not the **Vib Depth**
cents knob on **Expression**.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
