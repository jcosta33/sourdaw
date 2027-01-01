# Dutch Oven — Reverb

Dutch Oven is a reverb. Reach for it when a track or bus needs a space around it — a hall, a room,
a plate, a spring, or a reverse build-up. A saturator can run in the reverb loop. **Vintage**
colours the output. Both stay off, or **Modern**, until you change them.

The window's title row reads **Dutch Oven** and holds the preset name with previous and next
arrows, **Presets**, and the tabs **Reverb** and **Signal flow**. The panel is labelled
**Dutch Oven controls** and opens on **Reverb**: the algorithm keys at the top with the **Decay
time** beside them, the **Tail view** with its six **Decay EQ** points under them, then the controls
in four groups. A new device is on **Plate**, and its preset name reads **Custom**.

**Type** Audio effect · **Category** Reverb · **Load from** Sidebar → Effects → Dutch Oven

## At a glance

- Five algorithms: **Plate**, **FDN 8**, **FDN 16**, **Spring**, **Reverse**.
- Eight presets that each replace the whole patch with a starting point.
- Mix, decay, pre-delay, size, low and high cuts, modulation, and an optional shimmer and saturator.
- Two tabs: **Reverb** and **Signal flow**.
- Four control groups: **First reflections**, **Tail**, **Character**, and **Output**.
- A **Tail view** of the measured decay by frequency, with the six-band **Decay EQ** on its curve.

## First moves

1. Add Dutch Oven to a track or bus and play material through it.
2. Raise **Mix** if the space is too quiet — it starts at 30% wet.
3. If you want a starting point, open **Presets** and choose one, or step with the arrows.
4. Leave the algorithm on **Plate** until you know you want a different engine. Switching keeps the
   other values; some controls go grey.

## Algorithm

Algorithm is the first choice, not a flavour applied afterwards. Each one is a different reverb,
and each one reads a different subset of the controls. The ones it does not read stay in place and
go grey, and hovering or focusing one tells you which algorithm cannot hear it and why — so the
layout never shifts under you when you switch, and a control that does nothing is never mistaken
for a control that is broken. Greying refuses your hand only: automation lanes, saved values, and
anything already drawn are untouched.

| Algorithm   | What you get                                                                 |
| ----------- | ---------------------------------------------------------------------------- |
| **Plate**   | The default. A tank with early reflections, freeze, shimmer, and saturation. |
| **FDN 8**   | An eight-delay network. Decay reads in seconds.                              |
| **FDN 16**  | A sixteen-delay network. Decay reads in seconds.                             |
| **Spring**  | A spring tank. The **Spring** preset also switches to this.                  |
| **Reverse** | A reverse build-up. Mono: both sides carry the same signal.                  |

Every algorithm ignores something, and the table above only lists what each one _is_. Stated the
other way round, because a greyed control needs a page to look it up on:

| Algorithm              | Ignores                                                                                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Plate**              | No control. **Decay EQ** is silent while **Freeze** is on, and at **Decay** 0.999.                                                                   |
| **FDN 8** / **FDN 16** | Mod rate, Diffusion, Freeze, Shimmer (with Amount and the pitch keys), Gravity, the saturation curve, Density                                        |
| **Spring**             | Mod rate, Freeze, Shimmer, Gravity, Saturation, the saturation curve, Density, Early/Late                                                            |
| **Reverse**            | Damping, Pre-delay, Mod rate, Mod depth, Diffusion, Width, Freeze, Shimmer, Gravity, Saturation, the saturation curve, Density, Early/Late, Decay EQ |

On **FDN 8** and **FDN 16**, the **Saturation** key still works; only the **Tanh / Cheby / Clip**
keys are ignored.

> [!WARNING]
> **Not yet active** on **FDN 8**, **FDN 16**, **Spring**, and **Reverse** for the ignored controls
> that could apply to that algorithm. They stay on screen, remember their values, and do not change
> the sound. Hover the control: if it "does not apply", that algorithm has no such stage; if it is
> "not implemented yet", the stage is missing.

Picking an algorithm writes only the algorithm. It does not reset Mix, Decay, or the rest.

## Presets

**Presets** in the title row opens the list: **Hall**, **Room**, **Plate**, **Chamber**,
**Cathedral**, **Shimmer**, **Infinite**, and **Spring**. **Search presets** filters it by preset
name or by the group name **spaces**, which all eight share. The list stays open after you choose one.

Loading a preset replaces the whole patch, including algorithm and mix, with Dutch Oven's default
settings, then that preset's own **Size**, **Decay**, **Damping**, **Diffusion**, **Mod depth**, and
**Pre-delay**. **Shimmer** also turns **Shimmer** on, with **Amount** at 30%. **Spring** also
switches the algorithm to **Spring**. **Infinite** pushes **Decay** to the top of the Plate range,
which silences **Decay EQ** until you turn Decay down. One undo takes back the whole load.

The title row names a preset only while every setting matches it, and reads **Custom** otherwise.
The arrows step from the name shown, in the list's order, and wrap at the ends. From **Custom**,
next loads **Hall**, the first, and previous loads **Spring**, the last.

A new device uses the default settings below, which match no preset. **Hall** has a longer decay and
a 20 ms pre-delay.

Presets have no automation lane. The controls they write do.

## Control groups

Under the tail view the controls sit in four groups: **First reflections**, **Tail**,
**Character**, and **Output**. They stand side by side when the window is at its full width, and in
two columns or one when it is narrower. Every control is always on screen.

Each group's knob rings have their own colour. A knob with no effect shows a plain grey ring, and a
key with no effect goes grey; in a row of choices, the one that is set stays readable. An on/off key
with no effect also reads as off; its saved setting is kept.

## First reflections

| Control        | Range       | Default | What it does                                                                                                                                                            |
| -------------- | ----------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Pre-delay**  | 0 to 500 ms | 15 ms   | Delays the start of the reverb, including on **Spring**. Grey on **Reverse**.                                                                                           |
| **Size**       | 0 to 100%   | 75%     | How large the space reads. On **Plate**, this spaces the early reflections; the tank delays stay put. On **Reverse**, this is the build-up length, from 0.5 s to 3.0 s. |
| **Early/Late** | 0 to 100%   | 40%     | Early reflections against the tank. 0% is all early, 100% is all tank. Grey on **Spring** and **Reverse**.                                                              |

On **Plate**, the early-reflection spacing starts at the default **Size** of 75%. Resetting the
device restores that spacing.

## Tail

| Control       | Range          | Default | What it does                                                                                                                                                                                                                                                                                                                                                |
| ------------- | -------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Decay**     | 0 to 0.999     | 0.500   | How long the tail lasts on **Plate**, **Spring**, **FDN 8**, and **FDN 16**. **Plate** and **Spring** show the coefficient. **FDN 8** and **FDN 16** show seconds (~1.7 s at the default, up to ~29.8 s at the top). **Spring** stops the knob at 0.95. On **Reverse**, Decay is the level of the reversed grain, not its duration; the knob stops at 0.99. |
| **Damping**   | 0 to 100%      | 30%     | High frequencies die faster in the tail as you raise it. Grey on **Reverse**. **Spring** stops the knob just shy of the top.                                                                                                                                                                                                                                |
| **Diffusion** | 0 to 100%      | 75%     | Spreads the incoming sound before the tank. Grey on **FDN 8**, **FDN 16**, and **Reverse**.                                                                                                                                                                                                                                                                 |
| **Freeze**    | On / Off       | Off     | Holds the tank at full sustain and closes the input. Grey off **Plate**.                                                                                                                                                                                                                                                                                    |
| **Density**   | 0 to 100%      | 100%    | How tightly the plate tank is coupled. Grey off **Plate**.                                                                                                                                                                                                                                                                                                  |
| **Gravity**   | −1.00 to +1.00 | +0.50   | Changes how the plate tank rings. Grey off **Plate**.                                                                                                                                                                                                                                                                                                       |

Once the tail has been measured, the **Decay** readout shows the measured 1 kHz time in seconds, on
**Plate** and **Spring** too.

## Character

| Control                 | Range                  | Default    | What it does                                                                                                       |
| ----------------------- | ---------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------ |
| **Saturation**          | On / Off               | Off        | Saturator in the reverb loop. Grey on **Spring** and **Reverse**. Live on **Plate** and on **FDN 8** / **FDN 16**. |
| **Tanh · Cheby · Clip** | those three            | **Tanh**   | Saturation curve. Grey until **Saturation** is on. Live on **Plate** only.                                         |
| **Vintage**             | **Modern · 80s · 70s** | **Modern** | Output colour. **80s** and **70s** change bandwidth and noise on the whole output, not only the wet.               |
| **Shimmer**             | On / Off               | Off        | A pitch shifter in the loop. Grey off **Plate**.                                                                   |
| **Fifth · Octave**      | those two              | **Octave** | Shimmer pitch interval. Grey until **Shimmer** is on, and off **Plate**.                                           |
| **Amount**              | 0 to 100%              | 20%        | How much shimmer. Grey until **Shimmer** is on, and off **Plate**.                                                 |
| **Mod rate**            | 0.1 to 5.0 Hz          | 1.0 Hz     | Modulation speed. Grey on **FDN 8**, **FDN 16**, **Spring**, and **Reverse**.                                      |
| **Mod depth**           | 0 to 100%              | 30%        | Modulation amount. Grey on **Reverse**. **Freeze** on **Plate** also holds depth at 0 while it is on.              |

On **Plate**, **Freeze** silences shimmer in the tank while keeping the **Shimmer** setting. If
**Shimmer** is on, it resumes automatically when you turn **Freeze** off.

## Output

| Control      | Range           | Default  | What it does                                                                                                                                                      |
| ------------ | --------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Mix**      | 0 to 100%       | 30%      | Wet against dry.                                                                                                                                                  |
| **Width**    | 0 to 100%       | 50%      | Stereo width. The knob travels 0 to 2; the readout is that value as a percentage of 2. Grey on **Reverse** (the build-up is mono).                                |
| **Low cut**  | 20 to 1000 Hz   | 80 Hz    | High-pass on the wet signal, before Mix. The dry path is unfiltered.                                                                                              |
| **High cut** | 1.0 to 20.0 kHz | 12.0 kHz | Low-pass on the wet signal, before Mix. The dry path is unfiltered. From 1000 Hz up the readout is in kHz to one decimal, for example `12.0 kHz`, on either knob. |

## Tail view and Decay EQ

The **Tail view** sits between the algorithm keys and the control groups. It shows how long the tail
rings at each frequency, from 20 Hz to 20 kHz: the top line is the number of seconds until the tail
is 60 dB down, a thinner line marks every 10 dB before that, and the shade runs from orange through
dark ember to ash as the tail dies away. The times are measured by running the reverb itself, not
estimated. While a new setting is measured the last curve stays, and if it cannot be measured the
view says so. The axis steps up as the tail grows, to 60 seconds; a longer tail reads **Over 60
seconds**.

Six points sit on the curve: **LF** (100 Hz), **LM** (400 Hz), **Mid** (1.2 kHz), **UM** (3.5 kHz),
**HF** (8 kHz), and **Air** (12 kHz). Drag a point up or down, or focus it and use the arrow keys.
Each value is a multiplier on that band's decay, from 0.25× to 4.0×. 1.0× is the base decay — the
default for every band, and the setting that leaves that band alone. One drag is one undo step.

Decay EQ is relative to what the tail already loses on each pass. It does nothing while **Freeze**
is on (there is no decay to multiply): the view shows a held block with no points. On **Reverse** it
has no loop to act on: the view shows the length of the reversed build-up, with no points. On
**Plate** it also does nothing at **Decay** 0.999 or above: the points stay on the curve but do not
move until you turn Decay down. Hover or focus the view or a point to read why. The saved values are
kept throughout.

## Signal flow tab

The **Signal flow** tab holds a diagram of the current path and an **Impulse Response** browser.

The **Signal flow** diagram follows the current algorithm and shows when **Shimmer** and **Freeze**
are engaged. It is a picture of the path, not a parameter.

The **Impulse Response** browser takes a WAV, AIFF, or FLAC file by **Choose impulse response** or
by dragging it onto the drop zone. It shows the file name and a waveform preview, and keeps them
while you move between the two tabs.

> [!WARNING]
> **Not yet active.** The browser is preview only: it does not change the reverb. There is no
> convolution choice among the algorithms.

## Meters and readouts

The knobs and the **Tail view** are on the **Reverb** tab.

| Readout           | Shows                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------- |
| **Knob readouts** | Each knob's value. **Decay** shows the measured 1 kHz time once there is one.                               |
| **Tail view**     | The measured seconds until the tail is 60 dB down, by frequency, with the **Decay EQ** points on the curve. |
| **Decay time**    | The same measured time at 100 Hz, 1 kHz and 8 kHz, beside the algorithm keys. **Length** on **Reverse**.    |

## Automation and control

These panel controls have automation lanes. The lane uses the longer name where the two differ:

| On the panel     | In automation lanes               |
| ---------------- | --------------------------------- |
| **Mix**          | Mix                               |
| **Decay**        | Decay                             |
| **Damping**      | Damping                           |
| **Pre-delay**    | Pre-Delay                         |
| **Size**         | Size                              |
| **Mod rate**     | Mod Rate                          |
| **Mod depth**    | Mod Depth                         |
| **Diffusion**    | Diffusion                         |
| **High cut**     | High Cut                          |
| **Low cut**      | Low Cut                           |
| **Width**        | Width                             |
| **Freeze**       | Freeze                            |
| **Shimmer**      | Shimmer                           |
| **Amount**       | Shimmer Amount                    |
| **Gravity**      | Gravity                           |
| **Early/Late**   | Early/Late                        |
| **Density**      | Density                           |
| Decay EQ sliders | Decay EQ LF, LM, Mid, UM, HF, Air |

The shimmer pitch keys, **Saturation**, the saturation curve keys, **Algorithm**, and **Vintage** do
not appear as lanes. Neither do the presets, the tabs, the **Signal flow** diagram, or the
**Impulse Response** browser.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
