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
**Articulation** and **Legato** beside it (under it in a narrow window), and a strip below them with
**Play**, **Shape**, **Mics**, and **Output**. **Playing** shows **Dynamics** (**Crossfade**, the curve segments, **Release tails**,
**Dynamic tails**, and **Adaptive legato**), **Vibrato**, and **Humanize**. The pressed articulation is the patch
selection. It does not indicate which articulation is currently sounding.

Each Levain on a track keeps its own instrument, knobs, and sound. A second Levain is not a second
view of the first.

<!-- ac: SPEC-levain-multi-instance/AC-005, SPEC-levain-multi-instance/AC-011, SPEC-orchestra-daw-integration/AC-001 -->

## At a glance

- Choose an instrument from **Instruments** or with the step keys, then select a technique in
  **Articulation**.
- The eight performance knobs are on the **Stage** tab, in **Play**, **Shape**, and **Mics**.
- MIDI **CC1** is dynamics, **CC11** is expression, **CC2** is vibrato. The **Dynamics**,
  **Expression**, and **Vibrato** knobs send those.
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

The hall on **Stage** pictures the loaded bank as a concert hall, where each seat is one recording,
as the info icon in its top left corner says. Keys run from low on the left to high on the right.
Each block of arcs is an articulation, and inside a block the softer layers sit in front of the
louder ones.

The lit block is what plays. While another instrument loads, the hall keeps picturing the bank that
still sounds, under its own names, until the new one takes over. The light on the lit seats follows
**Dynamics**. The middle names the chosen articulation and counts its recordings. When the bank has
none for it, the **Long** block is lit and the middle reads **Plays the Long recordings**. Point at a
seat to read its keys, loudness, and take.

A block is coloured by how it is played: held notes (**Long**, **Tremolo**, trills, **Legato** and
the other sustained ones) sage, short strokes coral, and **Pizzicato** amber. The lit block takes
that colour in full and the others rest in a quieter tone of theirs. The knobs under **Legato**
light their arcs in the sage of held notes.

Click a block to choose its articulation, the same choice as in **Articulation**. With the
keyboard, choose from **Articulation**.

With no bank sounding yet, seats fill from the lowest key as one loads. A failed load shows its
text in the middle of the hall, and with no bank the hall reads **No recordings loaded**. A narrow
hall names only the lit block.

An export or a freeze loads its own copy of the bank. If that fails, the status reads **Last
render: samples failed**, the failure text follows **Last render:** under the hall, and the middle
still names the chosen articulation, because the bank you hear is fine. The notice waits while a
bank loads, gives way to a failed load, and stays until a later export or freeze loads its samples.

## Articulation

Choose a technique in **Articulation** on **Stage**. Each technique the loaded bank records has a row
with the number of loudness **Layers**, **Takes**, and **Recordings**, and a mark in the colour of its
block in the hall. The others are listed by name under **Not recorded for** the instrument and can
still be chosen. While the recordings are not known, every technique is listed by name. A saved
technique the instrument does not offer is named above them as unavailable.

<!-- ac: SPEC-orchestra-progressive-disclosure-ux/AC-005 -->

Strings (including **Solo Violin**) offer **Long**, **Long (nv)**, **Tremolo**, **Trill (half)**,
**Spiccato**, **Staccato**, **Pizzicato**, **Legato**, **Portamento**, **Con sordino**, **Flautando**,
and **Col legno**. Brass offers **Long**, **Long (nv)**, **Staccato**, **Marcato**, **Sforzando**,
**Legato**, **Flutter**, and **Muted**. Woodwinds offer **Long**, **Staccato**, **Legato**, **Trill
(half)**, and **Flutter**. Percussion is a single **Hit**.

A technique the loaded bank has no zones for plays its **Long** recordings.

## Playing

The **Playing** tab has three rows, **Dynamics**, **Vibrato**, and **Humanize**, each with its controls
on the left and a picture of what they do beside them. The pictures show settings, not the sound
being played.

## Dynamics

**Dynamics** on **Playing** has a **Crossfade** knob, the curve segments **Linear**, **S-curve**, and
**Log** (default **S-curve**), and the keys **Release tails**, **Dynamic tails**, and **Adaptive
legato**. The row takes the colour of the chosen articulation's family.

The picture shows the level of the soft and of the loud layer across the **Dynamics** knob of
**Play**, and marks where that knob stands. It always draws the S-curve, which is what plays.

| Control       | Range        | Default | What it does                                      |
| ------------- | ------------ | ------- | ------------------------------------------------- |
| **Crossfade** | 20 to 300 ms | 100 ms  | How long a CC1 move takes to change dynamic layer |

> [!WARNING]
> **Not yet active.** **Linear** and **Log** remember the choice for this session only. Playback stays
> on **S-curve**.
> [#2418](https://github.com/jcosta33/sourdaw/issues/2418)

## Vibrato

The picture follows the pitch of one held note over three seconds: in front with the **Vibrato** knob
of **Play** where it stands, and behind with that knob at the top.

| Control     | Range         | Default | What it does                                       |
| ----------- | ------------- | ------- | -------------------------------------------------- |
| **Depth**   | 0 to 50 ct    | 40 ct   | Maximum vibrato depth                              |
| **Slowest** | 2.0 to 7.0 Hz | 4.0 Hz  | Slowest vibrato rate. Cannot go above **Fastest**. |
| **Fastest** | 2.0 to 9.0 Hz | 7.0 Hz  | Fastest vibrato rate. Cannot go below **Slowest**. |
| **Fade-in** | 0 to 500 ms   | 200 ms  | Time the vibrato takes to reach its depth          |

With **Depth** at 0, the other three are dimmed; they can still be set.

## Legato

**Legato** stands under **Articulation** on **Stage**: a **Legato** key, default on, and three knobs.
**Adaptive legato**, default on, is a key in the **Dynamics** row of **Playing**.

Recorded slurs are transition samples from one note to the next. The shipped banks carry none, so
the engine glides between held notes on the **Long** recordings, and the panel reads **Glide 30 to
80 ms**. A bank with recorded slurs reads **Slurs Recorded**. With the **Legato** key off, notes
neither glide nor slur, the reading is **Off**, and the three knobs are dimmed; they can still be set.

| Control        | Range         | Default | What it does                                                |
| -------------- | ------------- | ------- | ----------------------------------------------------------- |
| **Slow above** | 150 to 500 ms | 300 ms  | Notes held longer than this use the slow transition         |
| **Fast below** | 30 to 200 ms  | 100 ms  | Notes closer than this use the fast transition              |
| **Portamento** | 0 to 127      | 64      | Notes with a velocity below this take a recorded portamento |

**Portamento** chooses between a recorded portamento and a recorded slur, so it is dimmed for a bank
without recorded slurs. It can still be set.

> [!WARNING]
> **Not yet active.** Turning **Adaptive legato** off remembers the click. Transition timing still
> follows the adaptive engine whenever **Legato** is on.
> [#2419](https://github.com/jcosta33/sourdaw/issues/2419)

## Humanize

**Humanize** on **Playing**. The picture shows 64 example notes, each with its own error in start,
pitch, level, and vibrato. They are not the notes of your song. A lane spans its knob's whole range,
and the brighter band inside it is what **Amount** lets through.

| Control      | Range        | Default | What it does                  |
| ------------ | ------------ | ------- | ----------------------------- |
| **Amount**   | 0 to 100%    | 50%     | How much of the spreads apply |
| **Timing**   | ±0 to ±25 ms | ±15 ms  | Start-time scatter            |
| **Tuning**   | ±0 to ±10 ct | ±5 ct   | Pitch scatter                 |
| **Loudness** | ±0 to ±15%   | ±8%     | Level scatter                 |
| **Vibrato**  | ±0 to ±30%   | ±15%    | Vibrato scatter               |

With **Amount** at 0%, the four spreads are dimmed; they can still be set.

## Mics

**Mics** in the strip on **Stage** shows only positions present in the loaded bank, and counts them
under **Loaded**. The shipped banks provide **Close**. A mic has an on/off key, **Level** from silence
to unity (0 dB), and **Pan** from left to right. A switched-off mic keeps both settings: the knobs
are dimmed and can still be set. With one mic the key carries the mic's name. With more, a menu under
**Mics** picks the mic whose **Level** and **Pan** are shown, and its **On** key stands beside the
heading. **Space** is dimmed and reads **No Room mic** when the loaded bank has no Room position.

## Performance knobs

Eight knobs: **Dynamics**, **Expression**, and **Vibrato** in **Play**; **Tone**, **Attack**,
**Release**, and **Tightness** in **Shape**; **Space** in **Mics**. Each double-clicks to its middle.
A fresh patch has **Expression** at the top, **Vibrato** at the bottom, and the rest in the middle.

| Knob           | Fresh  | Reads                 | What it does                             |
| -------------- | ------ | --------------------- | ---------------------------------------- |
| **Dynamics**   | 50%    | 0 to 100%             | Sends MIDI CC1                           |
| **Expression** | 100%   | 0 to 100%             | Sends MIDI CC11                          |
| **Vibrato**    | 0 ct   | 0 ct to **Depth**     | Sends MIDI CC2                           |
| **Tone**       | 0.0 dB | −6 to +6 dB of tilt   | Lifts the highs and lowers the lows      |
| **Attack**     | 1.0×   | 0.3× to 4.0× the time | Envelope attack scale                    |
| **Release**    | 1.0×   | 0.3× to 4.0× the time | Envelope release scale                   |
| **Tightness**  | 50%    | 0 to 100%             | Inverse of humanize amount at the engine |
| **Space**      | 50%    | 0 to 100%             | Close vs Room mix at the engine          |

The knob position stays with this session. It does not rewrite **Humanize** or **Mics**, so those
controls can disagree with the last **Tightness** or **Space** move until you turn them again.

<!-- ac: SPEC-orchestra-progressive-disclosure-ux/AC-004 -->

## Output

**Master** is in **Output**, at the end of the strip on **Stage**. **Release tails** and **Dynamic
tails** are in the **Dynamics** row of **Playing**.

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
**Articulation**.

## Presets

Levain has no factory-preset drawer on this panel. Instrument, current articulation, **Crossfade** and
the **Vibrato** row's knobs, Legato knobs, Humanize knobs, Mics, and Output **Master** save with the
project, per Levain.

The performance knobs, **Find an instrument**, the family keys, and the **Linear** / **S-curve** /
**Log** segments stay with this session.

<!-- ac: SPEC-levain-multi-instance/AC-010 -->

## Automation and control

**Master**, **Humanize**, **Vibrato**, and **Legato** appear as automation lanes.

**Master**, **Humanize**, and **Legato** follow the **Output** **Master** knob, the **Humanize**
**Amount** knob, and the **Legato** key.

**Vibrato** is 0 to 1 and drives vibrato depth as a CC-style amount. It is not the **Depth** cents knob
of the **Vibrato** row.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
