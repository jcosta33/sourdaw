# Toaster — Drums

Toaster is a sixteen-pad drum instrument with a step sequencer. It sits on a MIDI track, plays
synth drum voices, and can dump the pattern onto the timeline.

**Type** Instrument · **Category** Drums · **Load from** Sidebar → Instruments → Toaster

The Instruments card reads **808/909 synth engines · Step sequencer · 16 pads**.

The top row holds **Pad bay**, **Transport**, and **Macros**. Below it, the **Kits**, **Pad**,
**Pattern**, and **Mixer** tabs switch the working area. A Toaster opens on the **Kits** tab.

Each Toaster on a track keeps its own kit, pattern, and knobs. A second Toaster is not a second
view of the first.

## At a glance

- **Pad bay** holds sixteen pads. Click a pad to select it and to hit it. The **Pad** tab shows the
  selected pad's knobs. **16 Levels** and **Repeat** change what the pads play.
- The **Pattern** tab holds the step grid, one row per pad. Click a step to toggle it. Alt-drag a
  step up or down to set velocity. Right-click a step, or press **L** on it, to open **Step
  Settings**.
- **Transport** **Play** runs Toaster's sequencer at the arrangement tempo. **To timeline** writes
  the pattern onto the track. Play is live only: the sequencer is not part of export or native
  playback until **To timeline** writes the pattern to the track.
- **Macros** holds **Swing**, **Master**, **Space**, **Spray**, **Bits**, and **Dust**. In the
  **Pattern** tab, **Groove** assigns a timing template and **Amount**.
- **Pattern morph** blends the selected pattern toward a B target. **Copy selected pattern as B**
  creates that target from the selected pattern.
- **Straight** is the no-op groove. Pick a feel in **Template** and set **Amount**.

## First moves

1. Add Toaster from the Instruments sidebar. It opens on the **Kits** tab with kit **Plain Bread**,
   pattern **Pattern A1**.
2. Click **Kick** in **Pad bay** to select it.
3. Open the **Pattern** tab and click a few steps on the Kick row.
4. Click **Play** in **Transport**.
5. Drag **Master** in **Macros** if the kit is too loud.

## Pad bay

Heading **Pad bay** in the row above the tabs. It holds the sixteen pads and the **16 Levels** and
**Repeat** toggles.

Click a pad to select it and to hit it; with **16 Levels** on, a pad triggers a level instead. The
**Pad** tab shows the selected pad's number (1–16), name, and engine label.

On **Plain Bread**, Closed HH and Open HH show **C1** — they share a choke group, so hitting one
cuts the other.

<!-- ac: SPEC-drum-machine/AC-003, SPEC-drum-machine/AC-006 -->

**Plain Bread** pad names, left to right, top to bottom: **Kick**, **Snare**, **Closed HH**,
**Open HH**, **Clap**, **Rim**, **Low Tom**, **Mid Tom**, **Hi Tom**, **Crash**, **Ride**,
**Cowbell**, **Clave**, **Shaker**, **FM Block**, **FM Bell**. Kick is MIDI note 36, and each
next pad is one semitone up. Older Toaster instances that use the original layout can still
show **Perc 1** and **Perc 2**.

A muted pad shows **Mute** over the button.

| Control       | Range    | Default | What it does                                                     |
| ------------- | -------- | ------- | ---------------------------------------------------------------- |
| **16 Levels** | off / on | off     | Reassigns the pads to levels of the selected pad.                |
| **Repeat**    | off / on | off     | Retriggers a held pad at the selected rate until you release it. |

**16 Levels** reveals a target select: **Tune**, **Velocity**, **Decay**, or **Filter**. A target
the selected pad's engine cannot change is disabled, and each pad shows its level value.
**Repeat** reveals a rate select: **1/4**, **1/8**, **1/16**, **1/32**, **1/4T**, **1/8T**,
**1/16T**, or **1/32T**; the default is **1/16**. With **16 Levels** on, each retrigger uses the
level under the pad.

## Transport

Heading **Transport**. It holds the transport buttons and the **Pattern** row.

| Control           | What it does                                                                                                                                                                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Play**/**Stop** | Starts or stops Toaster's sequencer at the arrangement tempo. An unusable assigned groove disables **Play**. **Stop** stays available while the sequencer is running. Use **To timeline** to write the pattern for export and native playback. |
| **To timeline**   | Writes the pattern onto the track as MIDI notes. Disabled when the assigned groove is not usable.                                                                                                                                              |

The **Pattern** row names the active pattern, for example **Pattern A1**. When the kit has more
than one pattern, each pattern gets a chip; click a chip to switch the active pattern.

Status copy includes **Straight timing is active; no groove is assigned.** when nothing is assigned,
and **The assigned groove is compatible with this pattern.** when it is.

The LED reads `N voices`.

## Macros

Heading **Macros**. These kit-wide knobs share the top row.

| Control    | Range       | Default | What it does                    |
| ---------- | ----------- | ------- | ------------------------------- |
| **Swing**  | 0 to 100%   | 0%      | Delays even sequencer steps     |
| **Master** | 0 to 200%   | 100%    | Kit output                      |
| **Space**  | 0 to 100%   | 15%     | Global reverb mix               |
| **Spray**  | 0 to 100%   | 0%      | Global delay mix                |
| **Bits**   | 4 to 16 bit | 16 bit  | Lo-fi bit depth. 16 bit is off. |
| **Dust**   | 0 to 100%   | 0%      | Lo-fi mix                       |

<!-- ac: SPEC-drum-machine/AC-009 -->

## Kits

The **Kits** tab is the opening tab. Inside it, heading **Kit shelf**. Search placeholder **Find a
loaf**. Click a kit to load it. The loaded kit stays highlighted. **Find a loaf** stays with this
session.

A fresh Toaster is **Plain Bread**.

## Pad

The **Pad** tab shows the selected pad. Heading **Selected pad**: the pad's number, name, and engine
label above its knobs.

| Control    | Range          | Default | What it does                                      |
| ---------- | -------------- | ------- | ------------------------------------------------- |
| **Hit**    | 0 to 100%      | 50%     | Decay                                             |
| **Tone**   | 0 to 100%      | 50%     | Brightness of the voice                           |
| **Crunch** | 0.0 to 10.0    | 0.0     | Drive                                             |
| **Level**  | 0 to 100%      | 80%     | Pad volume                                        |
| **Pan**    | −1.00 to +1.00 | 0.00    | Left / right                                      |
| **Bright** | 20 Hz to 20.0k | 20.0k   | Filter cutoff. Readout switches to `Nk` at 1 kHz. |

A knob the pad's engine cannot change shows **Unavailable**.

## Pattern

Heading **Pattern story**. The kit name is the title. Tiles: **Step** (playback cursor, 1-based),
**Swing**, and **Voices**.

### Pattern morph

**Pattern morph** blends the selected pattern (A) toward a different B target. **Copy selected
pattern as B** copies A to a new pattern and chooses it as the B target. Choose **B target**, then
turn **Morph on**. **Position** runs from 0% (A) to 100% (B); the morph toggle stays disabled until
the target differs from the active pattern. To edit B, select it in **Transport**'s **Pattern** row;
morph turns off while B is selected. Select A again and turn morph back on to hear A → B.

### Step grid

The grid caption is **Click to toggle · Alt-drag a step up/down to set velocity · Right-click or
press L to sound-lock engine**. Default grid is 16 steps, one bar. A new step is off, velocity 80%
if you turn it on.

Right-click a step, or focus it and press **L** (or the **Context Menu** key), to open **Step
Settings**.

| Menu                  | Choices                                                       |
| --------------------- | ------------------------------------------------------------- |
| **Ratchets**          | None, 2×, 3×, 4×, 8×                                          |
| **Condition**         | always, fill, not-fill, first, not-first                      |
| **Probability**       | 100%, 75%, 50%, 25%, 10%                                      |
| **Micro-timing**      | -25%, -10%, On Beat, +10%, +25%                               |
| **Sound Lock Engine** | Drum engines, plus **Clear Sound Lock** when the step has one |

On an active step, a white dot means probability is below 100%, an `N×` mark means a ratchet, a
condition other than `always` is labelled, and a sound lock shows its engine.

### Fill tools

Heading **Fill tools**. Two number fields with **of** between them, then **Toast**.

| Control   | Range   | Default | What it does                                         |
| --------- | ------- | ------- | ---------------------------------------------------- |
| Hits      | 0 to 32 | 4       | How many onsets **Toast** writes on the selected pad |
| Steps     | 1 to 64 | 16      | Cycle length **Toast** uses                          |
| **Toast** | —       | —       | Writes an even Euclidean rhythm onto that pad's row  |

Hits and Steps stay with this session.

<!-- ac: SPEC-drum-machine/AC-013 -->

### Groove

Heading **Groove**. Label **Template** (select **Pattern groove template**). Label **Amount** with a
percentage and a range 0 to 1, default 100% on **Straight**.

**Straight** does not move the steps. **Play** stays enabled for **Straight** and for a compatible
assigned groove.

<!-- ac: SPEC-drum-machine-groove-templates/AC-002 -->

## Mixer

The **Mixer** tab shows the **Pad mixer** card. One strip per pad: volume, a pan indicator, **M**,
**S**, truncated name.

| Control | Range     | Default | What it does                                     |
| ------- | --------- | ------- | ------------------------------------------------ |
| Volume  | 0 to 100% | 80%     | Same value as **Pad** tab **Level**              |
| **M**   | off / on  | off     | Mute                                             |
| **S**   | off / on  | off     | Solo. Any soloed pad silences pads that are not. |

The pan row is a picture of the **Pad** tab **Pan**, not a second pan control. Mint and cyan dots on
the fader mean that pad has reverb or delay send in the kit; there is no send knob on this panel.

## Presets

Kits, pad knobs, mixer mute/solo, the step grid, **Macros** knobs, **Pattern morph**, and the
Template assignment save with the project, per Toaster.

**Find a loaf**, Fill **Hits** / **Steps**, **16 Levels**, and **Repeat** stay with this session.

## Automation and control

**Master**, **Reverb**, **Delay**, and **Swing** appear as automation lanes.

**Master** and **Swing** follow the **Macros** knobs of those names. **Reverb** follows **Space**.
**Delay** follows **Spray**.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
