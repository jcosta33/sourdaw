# Toaster — Drums

Toaster is a sixteen-pad drum instrument with a step sequencer. It sits on a MIDI track, plays
synth drum voices, and can dump the pattern onto the timeline.

**Type** Instrument · **Category** Drums · **Load from** Sidebar → Instruments → Toaster

The Instruments card reads **808/909 synth engines · Step sequencer · 16 pads**. Adding Toaster
from that card also adds a track for each pad under the Toaster track.

The top of the panel holds the kit chooser and the **Pattern** and **Mixer** tabs. The pads are on
the left. **Play**, the pattern picker, and **To timeline** sit above the step grid on the right. The
selected pad's knobs, **Whole kit**, and **Pattern tools** run along the bottom. A narrow window
stacks these.

Each Toaster on a track keeps its own kit, pattern, and knobs. A second Toaster is not a second
view of the first.

## At a glance

- Sixteen pads. Click a pad to select it and to hit it. The knobs at the bottom left shape the
  selected pad.
- The step grid is one row per pad. Click a step to toggle it. Alt-drag a step up or down to set
  velocity. Right-click a step for its other settings.
- **Play** runs Toaster's sequencer at the arrangement tempo. **To timeline** writes the pattern onto
  the pad tracks. Play is live only: the sequencer is not part of export or native playback until
  **To timeline** writes the pattern to the timeline.
- Step edits can't be undone. See [Undo](#undo).
- **Straight** is the no-op groove. Do not hunt the template menu for a catalogue; pick a feel and
  set the amount.

## First moves

1. Add Toaster from the Instruments sidebar. It opens on kit **Plain Bread**, pattern
   **Pattern A1**.
2. Click **Kick**, then click a few steps on the Kick row.
3. Click **Play**.
4. Drag **Master** under **Whole kit** if the kit is too loud.

## Kits

The kit's name is at the top of the panel. **Previous kit** and **Next kit**, the arrows on either
side, step through all kits in a fixed order of their own and wrap round at the ends.

**Kits** opens the list of kits in place of the step grid or mixer. The kits stand in five trays:
**Machines**, **Club**, **Beats**, **Played**, and **Texture**. Click a name to load that kit. The
loaded kit stays highlighted and the list stays open. Point at a name to read the kit's category and
description. **Find a loaf** searches names, descriptions, and tags. A tray without a match is
dimmed.

Close the list with **Kits** again, by clicking **Pattern** or **Mixer**, or with Escape while the
focus is anywhere in Toaster's panel. With text in **Find a loaf**, the first Escape there clears it
and the second closes the list. By keyboard, Tab to a button or row and press Enter or Space. When
you open the list with the keyboard, the focus starts in **Find a loaf**.

Loading a kit replaces the pads, patterns, and kit knobs. A fresh Toaster is **Plain Bread**.

## Pads

Click a pad to select it and hit it. By keyboard, Tab to the pad and press Enter or Space. Each pad
shows its name and engine. A muted pad shows **Mute**.

On **Plain Bread**, Closed HH and Open HH show **C1** — they share a choke group, so hitting one
cuts the other.

**Plain Bread** pad names, left to right, top to bottom: **Kick**, **Snare**, **Closed HH**,
**Open HH**, **Clap**, **Rim**, **Low Tom**, **Mid Tom**, **Hi Tom**, **Crash**, **Ride**,
**Cowbell**, **Clave**, **Shaker**, **FM Block**, **FM Bell**. Kick is MIDI note 36, and each
next pad is one semitone up. Older Toaster instances that use the original layout can still
show **Perc 1** and **Perc 2**.

While one pad's own track is selected, the panel stays on that pad.

While the pattern plays, the pads light with it. Only steps that are sure to sound light a pad:
**Plays** set to **Always** and **Chance** at 100%. The pattern does not light the pads in **16
levels**, or with reduced motion turned on.

<!-- ac: SPEC-drum-machine/AC-016 -->

### 16 levels and Repeat

Two buttons sit above the pads. Each is on or off.

**16 levels** spreads the selected pad across all sixteen pads, from the lowest level to the highest.
The menu beside it picks what the levels change: **Tune**, **Velocity**, **Decay**, or **Filter**. A
choice the pad's sound can't use is greyed out. The chosen **Tune**, **Decay**, or **Filter** level is
a temporary override: it does not change the pad's saved values, and the pad returns to its authored
sound when **16 levels** is off. There is no Tune knob; in **Tune**, level 8 is 0.0st. To choose
another pad while **16 levels** is on, click its name in the step grid or the mixer.

With **Repeat** on, holding a pad retriggers it until you let go. Hold the mouse button, or hold
Enter or Space. The menu beside it sets the rate, from 1/4 to 1/32, straight or triplet (**T**).

### Selected pad

The knobs at the bottom left shape the selected pad. The pad's name heads them.

<!-- ac: SPEC-drum-machine/AC-003, SPEC-drum-machine/AC-006 -->

| Control    | Range               | Default | What it does                                      |
| ---------- | ------------------- | ------- | ------------------------------------------------- |
| **Hit**    | 0 to 100%           | 50%     | Decay                                             |
| **Tone**   | 0 to 100%           | 50%     | Brightness of the voice                           |
| **Crunch** | 0.0 to 10.0         | 0.0     | Drive                                             |
| **Level**  | 0 to 100%           | 80%     | Pad volume                                        |
| **Pan**    | L100 to R100, **C** | C       | Left / right                                      |
| **Bright** | 20 Hz to 20.0k      | 20.0k   | Filter cutoff. Readout switches to `Nk` at 1 kHz. |

Drag a knob up or down; hold Shift for fine steps. Double-click or Alt-click resets it. With the
keyboard on a knob, use the arrow keys, Home, and End. A knob the pad's sound can't use is dimmed;
hover or focus it to see why. The **Whole kit** knobs work the same way.

## Pattern steps

The **Pattern** tab shows the step grid: step numbers across the top, one row per pad. Click a row's
name to select that pad without hitting it. The default grid is 16 steps, one bar. No control on this
panel changes a pattern's length. A new step is off, velocity 80% if you turn it on.

| To                 | Mouse               | Keyboard, with the step focused |
| ------------------ | ------------------- | ------------------------------- |
| Turn a step on/off | Click               | Enter or Space                  |
| Set velocity       | Alt-drag up or down | Alt+Up or Alt+Down, 5% a press  |
| Open step settings | Right-click         | L, or the menu key              |

Tab moves from step to step. Velocity runs from 5% to 100%, and a stronger step is drawn stronger.
Alt-drag counts from 50% where you press, not from the step's present velocity. Alt-drag does not
turn a step on, and the velocity keys work only on a step that is on.

A step that is on shows what is set on it:

- `N×` — the step repeats.
- A word or short code such as **FILL**, **!FILL**, **FIRST**, **F**, or **1** — when the step plays.
- A dot near the top right corner — chance below 100%.
- A name along the bottom — the step plays another sound.

A timing shift has no mark. Open the step's settings to see it.

<!-- ac: SPEC-drum-machine/AC-014 -->

### Step settings

The card names the pad and step. Choose a value and it applies and the card closes.

| Setting    | Choices                                                      | What it does                                                                 |
| ---------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| **Repeat** | **None**, 2×, 3×, 4×, 8×                                     | How many hits play inside the step                                           |
| **Plays**  | **Always**, **Fill**, **Not fill**, **First**, **Not first** | **First** is the first pass after **Play**; **Not first** is every later one |
| **Chance** | 100%, 75%, 50%, 25%, 10%                                     | How likely the step is to play on each pass                                  |
| **Timing** | -25%, -10%, **On beat**, +10%, +25%                          | Moves the hit early or late, as a share of one step                          |
| **Sound**  | **Pad's own**, or another drum engine                        | The sound this step plays                                                    |

**Repeat** spaces its hits evenly inside the step. Later hits taper in velocity, but never fall
below MIDI velocity 20.

A saved value that is not one of the choices is printed beside the setting's name.

Nothing in Toaster turns fill on. **Play** never sounds a **Fill** step, and a **Not fill** step is
never held back by it.

By keyboard, the card opens on the **Repeat** row. Left and Right move along a row, Up and Down move
between rows, and Home and End jump to a row's ends. Enter or Space chooses. Escape or Tab closes the
card. A click outside it, or resizing the window, closes it too.

## Play and To timeline

| Control           | What it does                                                                                                                                                                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Play**/**Stop** | Starts or stops Toaster's sequencer at the arrangement tempo. An unusable assigned groove disables **Play**. **Stop** stays available while the sequencer is running. Use **To timeline** to write the pattern for export and native playback. |
| **Step**          | The step the sequencer is on, counted from 1. Reads 1 while stopped.                                                                                                                                                                           |
| **To timeline**   | Writes the pattern at the playhead as MIDI clips on the pad tracks under the Toaster track. Same disable rule as **Play**.                                                                                                                     |

**To timeline** keeps velocity, repeats, timing shifts, swing, and groove. It does not keep
**Plays**, **Chance**, or **Sound**: every step that is on is written, with the pad's own note. Muting
or soloing a pad on this panel does not leave its notes out. One Undo takes the clips back.

Problems with the groove, morph, or **To timeline** show in red in the row above the grid.

## Patterns

The pattern picker sits beside **Play**. Its arrows step to the previous or next pattern. Click the
name for a list. By keyboard, Tab to an arrow or the name and press Enter or Space; in the list, use
the arrow keys and Enter. With one pattern there is nothing to choose, and the picker is disabled.

The only way to add a pattern on this panel is the **Copy as B** button, under **Morph**. There is
no control here to rename or delete one.

## Mixer

The **Mixer** tab swaps the step grid for one strip per pad. Click the tab, or Tab to the tabs, move
with Left and Right, and press Enter or Space. A narrow window scrolls the strips sideways.

| Control | Range     | Default | What it does                                     |
| ------- | --------- | ------- | ------------------------------------------------ |
| Fader   | 0 to 100% | 80%     | Same value as the pad's **Level**                |
| **M**   | off / on  | off     | Mute                                             |
| **S**   | off / on  | off     | Solo. Any soloed pad silences pads that are not. |

Drag a fader, or click along its track. With the keyboard on a fader, the arrow keys move it 5%, or
10% with Shift; Home and End go to the ends. Each strip also shows its pan, which you change with the
**Pan** knob. Click the pad's name to select it. **M**, **S**, and the name also answer to Enter or
Space.

## Pattern tools

### Euclid

| Control      | Range   | Default | What it does                                            |
| ------------ | ------- | ------- | ------------------------------------------------------- |
| Hits         | 0 to 32 | 4       | How many onsets **Toast it** writes on the selected pad |
| Steps        | 1 to 64 | 16      | Length of the rhythm **Toast it** writes                |
| **Toast it** | —       | —       | Writes an even Euclidean rhythm onto that pad's row     |

<!-- ac: SPEC-drum-machine/AC-013 -->

**Toast it** replaces which steps are on in that row of the current pattern. The rhythm is written
once: steps after **Steps** are turned off, and anything past the pattern's end is dropped.

### Groove

The **Groove** menu picks a groove template for the current pattern. The box beside it is the amount,
100% until you change it. Type a number and press Enter, drag the box up or down, or use the arrow
keys, Page Up, Page Down, Home, and End.

**Straight** does not move the steps. A template that does not fit the pattern shows a message and
disables **Play** and **To timeline** until you choose another. Hover the menu to read whether a
groove is assigned.

<!-- ac: SPEC-drum-machine-groove-templates/AC-002 -->

<!-- ac: SPEC-drum-machine/AC-015 -->

### Morph

**Morph** blends the current pattern, A, toward a second one, B.

1. Choose a pattern for B, or press **Copy as B** to copy the current one. The button shows while
   no B is chosen.
2. Click **Off** so that it reads **On**.
3. Set the percentage beside it: 0% is A, 100% is B. It takes the same typing, keys, and drag as the
   groove amount.

The blend changes what **Play** and **To timeline** use. The grid still shows A. Velocity, chance,
and timing move gradually; which steps are on, repeats, **Plays**, and **Sound** change over at the
middle. To edit B, choose it in the pattern picker. That turns morph off; choose A again and turn it
back on.

## Whole kit

| Control    | Range       | Default | What it does                            |
| ---------- | ----------- | ------- | --------------------------------------- |
| **Swing**  | 0 to 100%   | 0%      | Delays even sequencer steps             |
| **Space**  | 0 to 100%   | 15%     | Global reverb mix                       |
| **Spray**  | 0 to 100%   | 0%      | Global delay mix                        |
| **Bits**   | 4 to 16 bit | 16 bit  | Lo-fi bit depth, heard through **Dust** |
| **Dust**   | 0 to 100%   | 0%      | Lo-fi mix                               |
| **Master** | 0 to 200%   | 100%    | Kit output                              |

<!-- ac: SPEC-drum-machine/AC-009 -->

## Presets

Kits, pad knobs, mixer mute/solo, patterns and their step settings, **Whole kit** knobs, morph, and
the groove assignment save with the project, per Toaster.

The kit search, Euclid **Hits** and **Steps**, **16 levels**, and **Repeat** are not saved with the
project.

## Undo

Undo covers loading a kit, **Master**, the groove template and amount, and **To timeline**.

It does not cover step edits, step settings, **Toast it**, pad or mixer changes, the other knobs,
choosing a pattern, or morph.

Undo puts the previous kit back only while the new one is unchanged. Once you edit the new kit, Undo
can no longer bring the old one back.

## Automation and control

**Master**, **Reverb**, **Delay**, and **Swing** appear as automation lanes.

**Master** and **Swing** follow the **Whole kit** knobs of those names. **Reverb** follows **Space**.
**Delay** follows **Spray**.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
