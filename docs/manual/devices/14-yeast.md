# Yeast — MIDI FX

Yeast is a MIDI rack. It sits on a MIDI track and rewrites notes and CC before they reach an
instrument. It does not make sound on its own.

The panel header is **Rack frame** with an enabled count (`N/M enabled`), three task chips (**Phrase**,
**Rack**, **Notes**), and the **Arp On** / **Arp Off** toggle. It opens on **Phrase**.

**Type** MIDI effect · **Category** MIDI FX · **Load from** Sidebar → Effects → Yeast

The Effects card reads **Arpeggiator · Chord Generator · Scale Filter**.

Each Yeast device has its own rack. On **Rack**, **Processor chain** says **No processors yet.**
until you add processors from **Add processor** or click **Arp On** in the header. Switching between
**Phrase**, **Rack**, and **Notes** changes what you see without bypassing the rack. A second Yeast
on another track starts with its own empty rack and can keep a different chain.

## At a glance

- Three task views: **Phrase**, **Rack**, **Notes** (opens on **Phrase**).
- **Arp On** / **Arp Off** in the header adds or removes the first Arpeggiator.
- **Rack** holds the **Processor chain** and **Add processor** chips (**Standard** and **Generative**).
- **Notes** holds **Note activity** and the read-only **Phrase view** preview.
- Groove extraction from a MIDI clip, with **Straight** as the no-op template.

## First moves

1. Add Yeast to a MIDI track that already has an instrument after it, or add the instrument next.
2. Click **Arp On** in the header, hold a chord, and start the transport.
3. On **Phrase**, set **Mode**, **Rate**, **Latch**, **Gate**, **Swing**, **Octaves**, and **Velocity**, and edit the step pattern beside them.
4. Open **Notes** to watch **Note activity** and **Phrase view**. If it says to select a MIDI track, select the track that holds Yeast.
5. Open **Rack** to reorder, bypass, expand, remove, or add processors.

<!-- ac: SPEC-yeast/AC-001, SPEC-yeast/AC-002, SPEC-yeast/AC-018, SPEC-yeast/AC-024 -->

## Phrase view (on Notes)

Open **Notes** to see the preview. Heading **Phrase view**. Subtitle **Read-only preview of upcoming
rack output.** Pitch is up the picture, time runs left to right, duration is width, velocity is
brightness, and probability is opacity. Events fade as they meet the playhead.

| Tile            | Shows                                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------------- |
| **Preview**     | **Error**, **Unavailable**, **Initializing**, **Bypassed**, **Active**, **Silent**, or **Available** |
| **p95 latency** | Scheduling lag in milliseconds, or **—**                                                             |
| **Processors**  | `N active · N enabled · N bypassed · N failed`                                                       |

<!-- ac: SPEC-yeast/AC-011, SPEC-yeast/AC-025 -->

Bypassed processors stay dark in the picture. **On** / **Off** on a rack row is that bypass.

Unavailable copy includes **Select a MIDI track to preview Yeast output.**, **The selected MIDI
track is unavailable.**, **The selected track has no Yeast device.**, **Canvas preview is
unavailable.**, and **The Yeast runtime is unavailable.**

The picture is not a control.

## Phrase, Rack, Notes

The header task chips (**Phrase**, **Rack**, **Notes**) change which section of the panel you see.
They do not bypass the rack. The choice is this session only — it is not stored in the project.

| Chip       | What you get                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------ |
| **Phrase** | **Mode**, **Rate**, **Latch**, **Gate**, **Swing**, **Octaves**, **Velocity**, plus the **Arp** step pattern grid. |
| **Rack**   | **Processor chain** (reorder, bypass, expand, remove) and **Add processor** (**Standard** and **Generative**).     |
| **Notes**  | **Note activity** keyboard strip and the read-only **Phrase view** preview.                                        |

The header also shows `N/M enabled`, an **Error** status if the runtime reports one, and the
**Arp On** / **Arp Off** toggle.

## Phrase

**Arp On** / **Arp Off** in the header adds or removes the first Arpeggiator.

| Control                  | Range                                                                                     | Default     | What it does                                      |
| ------------------------ | ----------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------- |
| **Arp On** / **Arp Off** | those two                                                                                 | **Arp Off** | Adds or removes the first Arpeggiator             |
| **Mode**                 | **Up**, **Down**, **Up-Down**, **Down-Up**, **Random**, **Order**, **Chord**, **Pattern** | **Up**      | Arp walk                                          |
| **Rate**                 | 1 to 32, readout `1/N`                                                                    | `1/8`       | Step rate as a note denominator                   |
| **Latch**                | on / off                                                                                  | off         | Holds the chord after you release                 |
| **Gate**                 | 0.01 to 2 ×                                                                               | 0.8 ×       | Note length as a multiple of the step             |
| **Swing**                | 0 to 100%                                                                                 | 0%          | Shuffle on the arp                                |
| **Octaves**              | 1 to 4                                                                                    | 1           | How many octaves the arp spans                    |
| **Velocity**             | 1 to 127                                                                                  | 100         | Fixed velocity (see **Vel Mode** on the rack row) |

> [!WARNING]
> **Not yet active.** With **Arp Off**, **Mode**, **Rate**, **Latch**, **Gate**, **Swing**,
> **Octaves**, and **Velocity** still take a gesture and do not write. Clicking **Arp On** after
> turning them still starts at **Up**, `1/8`, Latch off, 0.8 ×, 0%, 1 octave, and Velocity 100.
> [#2411](https://github.com/jcosta33/sourdaw/issues/2411)

The **Arp** step pattern sits beside these controls on **Phrase** and binds the first Arpeggiator.
When no Arpeggiator is in the rack, it reads **Add an Arpeggiator to program a step pattern.** Click
a step to toggle it. Drag in the cell for velocity. Cycle octave, step type (**Note**, **Rest**,
**Tie**, **Chord**, **Random**), and note selector (**Next**, **Previous**, **Lowest**, **Highest**,
**Random**).

## Rack

**Processor chain** lists every processor in the rack. An empty list reads **No processors yet.**
Each row shows an expand/collapse arrow (**▶** / **▼**), the processor name (struck through when
bypassed), **↑** / **↓**, **On** / **Off**, and **✕**. Click the row name to expand its knobs.
**On** is live; **Off** is bypass.

**Add processor** inserts processors into the chain using two chip groups:

- **Standard**: **+ Arpeggiator**, **+ Chord Generator**, **+ Scale Quantizer**, **+ Harmonizer**,
  **+ Transposer**, **+ Note Repeater**, **+ Velocity**, **+ Humanizer**, **+ Groove**,
  **+ Note Filter**, **+ CC Generator**, **+ Chord Memory**.
- **Generative**: **+ Euclidean**, **+ Markov Chain**, **+ Mutation**.

## Notes

**Note activity** shows a keyboard strip that lights sounding notes. It is not a split point.
Below it sits **Phrase view**, the read-only preview of upcoming rack output.

## Processors

Expand a row to edit it. Names below are the add-chip names. Defaults are a fresh insert.

### Arpeggiator

| Control       | Range                             | Default     | What it does              |
| ------------- | --------------------------------- | ----------- | ------------------------- |
| **Mode**      | same eight as Phrase              | **Up**      | Walk                      |
| **Rate**      | 1 to 32                           | 8           | Denominator               |
| **Gate**      | 0.01 to 2                         | 0.8         | Length × step             |
| **Swing**     | 0 to 1                            | 0           | Shuffle                   |
| **Octaves**   | 1 to 4                            | 1           | Octave span               |
| **Oct Dir**   | **Up**, **Down**, **Up-Down**     | **Up**      | Octave walk               |
| **Vel Mode**  | **Input**, **Fixed**, **Random**  | **Input**   | Where velocity comes from |
| **Fixed Vel** | 1 to 127                          | 100         | Used when **Fixed**       |
| **Restart**   | **Free**, **On Note**, **On Bar** | **On Note** | When the pattern restarts |
| **Latch**     | (Phrase chip)                     | off         | Hold                      |

### Chord Generator

| Control       | Range                                                                                                                 | Default   | What it does    |
| ------------- | --------------------------------------------------------------------------------------------------------------------- | --------- | --------------- |
| **Chord**     | **Major**, **Minor**, **Dim**, **Aug**, **Sus2**, **Sus4**, **Dom7**, **Maj7**, **Min7**, **Dim7**, **9th**, **11th** | **Major** | Chord quality   |
| **Voicing**   | **Close**, **Drop 2**, **Drop 3**, **Spread**                                                                         | **Close** | Spacing         |
| **Strum**     | 0 to 100 ms                                                                                                           | 0 ms      | Spread in time  |
| **Strum Dir** | **Up**, **Down**                                                                                                      | **Up**    | Strum direction |

### Scale Quantizer

| Control       | Range                                                                                                                                                                            | Default     | What it does             |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ------------------------ |
| **Root**      | **C**, **C#**, **D**, **D#**, **E**, **F**, **F#**, **G**, **G#**, **A**, **A#**, **B**                                                                                          | **C**       | Tonic                    |
| **Scale**     | **Major**, **Minor**, **Harm Min**, **Mel Min**, **Dorian**, **Phrygian**, **Lydian**, **Mixolyd.**, **Pent Maj**, **Pent Min**, **Blues**, **Whole**, **Dimin.**, **Chromatic** | **Major**   | Allowed pitches          |
| **Remap**     | **Nearest**, **Up**, **Down**                                                                                                                                                    | **Nearest** | How off-scale notes move |
| **Transpose** | −7 to +7 deg                                                                                                                                                                     | 0 deg       | Scale-degree shift       |

### Harmonizer

| Control     | Range                                                                                   | Default   | What it does       |
| ----------- | --------------------------------------------------------------------------------------- | --------- | ------------------ |
| **Root**    | **C**, **C#**, **D**, **D#**, **E**, **F**, **F#**, **G**, **G#**, **A**, **A#**, **B** | **C**     | Tonic              |
| **Scale**   | **Major**, **Minor**, **Dorian**, **Mixolyd.**, **Pent.**, **Chromatic**                | **Major** | Harmony scale      |
| **Voice 1** | −7 to +7 deg                                                                            | 2 deg     | First extra voice  |
| **V1**      | **Off**, **On**                                                                         | **On**    | Enable Voice 1     |
| **Voice 2** | −7 to +7 deg                                                                            | 4 deg     | Second extra voice |
| **V2**      | **Off**, **On**                                                                         | **Off**   | Enable Voice 2     |

### Transposer

| Control    | Range         | Default | What it does       |
| ---------- | ------------- | ------- | ------------------ |
| **Semi**   | −12 to +12 st | 0 st    | Semitones          |
| **Oct**    | −3 to +3      | 0       | Octaves            |
| **Random** | 0 to 12 st    | 0 st    | Random extra range |

### Chord Memory

| Control       | Range           | Default | What it does                      |
| ------------- | --------------- | ------- | --------------------------------- |
| **Learn**     | button          | —       | Capture the held chord            |
| **Transpose** | **Off**, **On** | **On**  | Shift the stored chord with input |
| **Clear All** | button          | —       | Forget stored chords              |

### Note Repeater

| Control     | Range         | Default | What it does          |
| ----------- | ------------- | ------- | --------------------- |
| **Repeats** | 1 to 16       | 3       | Extra hits            |
| **Rate**    | 1 to 32       | 16      | Repeat denominator    |
| **Decay**   | 0 to 1        | 0.7     | Level drop per repeat |
| **Gate**    | 0.01 to 2     | 0.5     | Repeat length × step  |
| **Pitch**   | −12 to +12 st | 0 st    | Pitch step per repeat |

### Velocity

| Control    | Range                                                                | Default    | What it does             |
| ---------- | -------------------------------------------------------------------- | ---------- | ------------------------ |
| **Mode**   | **Pass**, **Fixed**, **Compress**, **Expand**, **Curve**, **Random** | **Pass**   | Velocity law             |
| **Fixed**  | 1 to 127                                                             | 100        | Used when **Fixed**      |
| **Amount** | 0 to 3                                                               | 0.5        | Compress / expand amount |
| **Curve**  | **Linear**, **Soft**, **Hard**, **S-Curve**                          | **Linear** | Curve shape              |

### Humanizer

| Control         | Range                                                      | Default   | What it does      |
| --------------- | ---------------------------------------------------------- | --------- | ----------------- |
| **Feel**        | **Tight**, **Loose**, **Drunk**, **Rushed**, **Laid Back** | **Tight** | Starting feel     |
| **Time Jitter** | 0 to 30 ms                                                 | 5 ms      | Timing spread     |
| **Vel Jitter**  | 0 to 30                                                    | 8         | Velocity spread   |
| **Offset**      | −30 to +30 ms                                              | 0 ms      | Mean timing shift |

### Note Filter

| Control     | Range           | Default | What it does         |
| ----------- | --------------- | ------- | -------------------- |
| **Low**     | 0 to 127        | 0       | Lowest MIDI note     |
| **High**    | 0 to 127        | 127     | Highest MIDI note    |
| **Vel Min** | 0 to 127        | 0       | Lowest velocity      |
| **Vel Max** | 0 to 127        | 127     | Highest velocity     |
| **Invert**  | **Off**, **On** | **Off** | Keep the other notes |

### Groove

<!-- ac: SPEC-yeast/AC-004, SPEC-yeast/AC-005, SPEC-yeast/AC-006, SPEC-yeast/AC-007, SPEC-yeast/AC-008, SPEC-yeast/AC-009, SPEC-yeast/AC-013, SPEC-yeast/AC-014, SPEC-yeast/AC-016, SPEC-yeast/AC-019, SPEC-yeast/AC-020, SPEC-yeast/AC-026 -->

| Control    | Range   | Default      | What it does                    |
| ---------- | ------- | ------------ | ------------------------------- |
| Template   | library | **Straight** | Which feel to apply             |
| **Amount** | 0 to 1  | 0.5          | How far the template is applied |

**Straight** is a no-op. Deleting a user template drops processors that used it back to
**Straight**. Extraction does not rewrite the source clip.

On a Groove row: **Extraction subdivision** (`1/8`, `1/16`, `1/32`, `1/16T`, default `1/16`),
**Select a MIDI clip**, **Preview groove**, **Drop MIDI clip to extract groove**, then **Save
groove** or **Cancel**. A quantized clip previews as **This MIDI clip is already Straight.** An
empty clip reads **This MIDI clip has no notes.** User templates can be **Rename**d and **Delete
template**.

### CC Generator

| Control    | Range                                                      | Default  | What it does      |
| ---------- | ---------------------------------------------------------- | -------- | ----------------- |
| **CC #**   | 0 to 127                                                   | 1        | Controller number |
| **Shape**  | **Sine**, **Tri**, **Square**, **Saw↑**, **Saw↓**, **S&H** | **Sine** | Wave              |
| **Rate**   | 1 to 32                                                    | 4        | Denominator       |
| **Min**    | 0 to 127                                                   | 0        | Low value         |
| **Max**    | 0 to 127                                                   | 127      | High value        |
| **Retrig** | **Off**, **On**                                            | **Off**  | Restart the wave  |

### Euclidean

| Control    | Range     | Default | What it does       |
| ---------- | --------- | ------- | ------------------ |
| **Hits**   | 0 to 32   | 5       | How many onsets    |
| **Steps**  | 1 to 32   | 8       | Cycle length       |
| **Rotate** | 0 to 31   | 0       | Pattern rotation   |
| **Rate**   | 1 to 32   | 16      | Denominator        |
| **Gate**   | 0.01 to 2 | 0.5     | Note length × step |
| **Note**   | 0 to 127  | 60      | MIDI note          |
| **Vel**    | 1 to 127  | 100     | Velocity           |

### Markov Chain

| Control  | Range     | Default | What it does       |
| -------- | --------- | ------- | ------------------ |
| **Rate** | 1 to 32   | 8       | Denominator        |
| **Gate** | 0.01 to 2 | 0.7     | Note length × step |
| **Vel**  | 1 to 127  | 100     | Velocity           |

The row also prints **Hold notes to set states**.

### Mutation

| Control   | Range     | Default | What it does          |
| --------- | --------- | ------- | --------------------- |
| **Depth** | 0 to 1    | 0.5     | How far values wander |
| **Rate**  | 0.1 to 10 | 1       | How fast they wander  |

## Presets

Yeast has no factory-preset drawer on this panel. The rack, processor parameters, and groove
assignments save with the project.

**Phrase** / **Rack** / **Notes** stay with this session.

## Automation and control

**Arp Mode**, **Rate**, **Gate**, and **Swing** appear as automation lanes.

> [!WARNING]
> **Not yet active.** Those four lanes remember drawn values and do not move the Arpeggiator on
> **Phrase** or an expanded rack row.
> [#2408](https://github.com/jcosta33/sourdaw/issues/2408)

Processor knobs on expanded rack rows save with the project. They are not extra lanes in that
list.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
