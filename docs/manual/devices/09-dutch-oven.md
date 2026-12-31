# Dutch Oven — Reverb

Dutch Oven is a reverb. Reach for it when a track or bus needs a space around it — a hall, a room,
a plate, a spring, or a reverse build-up. A saturator can run in the reverb loop. **Vintage**
colours the output. Both stay off, or **Modern**, until you change them.

The window's title row reads **Dutch Oven** and holds the preset name with previous and next
arrows, **Presets**, and the tabs **Reverb** and **Signal flow**. The panel is labelled
**Dutch Oven controls** and opens on **Reverb**, where the algorithm keys sit at the top, above the
**Core** card and the section chips. A new device is on **Plate**, and its preset name reads
**Custom**.

**Type** Audio effect · **Category** Reverb · **Load from** Sidebar → Effects → Dutch Oven

## At a glance

- Five algorithms: **Plate**, **FDN 8**, **FDN 16**, **Spring**, **Reverse**.
- Eight presets that each replace the whole patch with a starting point.
- Mix, decay, pre-delay, size, tone cuts, modulation, and an optional shimmer and saturator.
- Two tabs: **Reverb** and **Signal flow**.
- Sections for **Tone**, **Decay EQ**, **Shimmer**, **Motion**, and **Advanced**.
- A **Tail view** beside the controls, with a **Quick read** card below it.

## First moves

1. Add Dutch Oven to a track or bus and play material through it.
2. Raise **Mix** if the space is too quiet — it starts at 30% wet.
3. If you want a starting point, open **Presets** and choose one, or step with the arrows.
4. Leave the algorithm on **Plate** until you know you want a different engine. Switching keeps the
   other values; some knobs go grey.

## Algorithm

Algorithm is the first choice, not a flavour applied afterwards. Each one is a different reverb,
and each one reads a different subset of the knobs. The ones it does not read stay in place and go
grey, and hovering one tells you which algorithm cannot hear it and why — so the layout never
shifts under you when you switch, and a knob that does nothing is never mistaken for a knob that is
broken. Greying refuses your hand only: automation lanes, saved values, and anything already drawn
are untouched.

| Algorithm   | What you get                                                                 |
| ----------- | ---------------------------------------------------------------------------- |
| **Plate**   | The default. A tank with early reflections, freeze, shimmer, and saturation. |
| **FDN 8**   | An eight-delay network. Decay reads in seconds.                              |
| **FDN 16**  | A sixteen-delay network. Decay reads in seconds.                             |
| **Spring**  | A spring tank. The **Spring** preset also switches to this.                  |
| **Reverse** | A reverse build-up. Mono: both sides carry the same signal.                  |

Every algorithm ignores something, and the table above only lists what each one _is_. Stated the
other way round, because a greyed control needs a page to look it up on:

| Algorithm              | Ignores                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| **Plate**              | Nothing on the knobs. **Decay EQ** is silent while **Freeze** is on, and at **Decay** 0.999.                               |
| **FDN 8** / **FDN 16** | Rate, Diffuse, Freeze, Shimmer (and Amount and Pitch), Gravity, the saturation curve, Density                              |
| **Spring**             | Rate, Freeze, Shimmer, Gravity, Saturation, the saturation curve, Density, E/L                                             |
| **Reverse**            | Damp, Pre, Rate, Depth, Diffuse, Width, Freeze, Shimmer, Gravity, Saturation, the saturation curve, Density, E/L, Decay EQ |

On **FDN 8** and **FDN 16**, the **Saturation** switch still works; only the **Tanh / Cheby / Clip**
chips are ignored.

> [!WARNING]
> **Not yet active** on **FDN 8**, **FDN 16**, **Spring**, and **Reverse** for the ignored controls
> that could apply to that algorithm. They stay on screen, remember their values, and do not change
> the sound. Hover the control: if it "does not apply", that algorithm has no such stage; if it is
> "not implemented yet", the stage is missing.

Picking an algorithm writes only the algorithm. It does not reset Mix, Decay, or the rest.

## Presets

**Presets** in the title row opens the list: **Hall**, **Room**, **Plate**, **Chamber**,
**Cathedral**, **Shimmer**, **Infinite**, and **Spring**. **Search presets** filters it by name, and
the list stays open after you choose one.

Loading a preset replaces the whole patch, including algorithm and mix, with Dutch Oven's default
settings, then that preset's own **Size**, **Decay**, **Damp**, **Diffuse**, **Depth**, and **Pre**.
**Shimmer** also turns **Shimmer** on, with **Amount** at 30%. **Spring** also switches the
algorithm to **Spring**. **Infinite** pushes **Decay** to the top of the Plate range, which silences
**Decay EQ** until you turn Decay down. One undo takes back the whole load.

The title row names a preset only while every setting matches it, and reads **Custom** otherwise.
The arrows step from the name shown, in the list's order, and wrap at the ends. From **Custom**,
next loads **Hall**, the first, and previous loads **Spring**, the last.

A new device uses the default settings below, which match no preset. **Hall** has a longer decay and
a 20 ms pre-delay.

Presets have no automation lane. The knobs they write do.

## Core

The **Core** card sits under the algorithm keys and stays visible whichever section is chosen.

| Control   | Range       | Default | What it does                                                                                                                                                                                                                                                                                                                                                |
| --------- | ----------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Size**  | 0 to 100%   | 75%     | How large the space reads. On **Plate**, this spaces the early reflections; the tank delays stay put. On **Reverse**, this is the build-up length, from 0.5 s to 3.0 s.                                                                                                                                                                                     |
| **Decay** | 0 to 0.999  | 0.500   | How long the tail lasts on **Plate**, **Spring**, **FDN 8**, and **FDN 16**. **Plate** and **Spring** show the coefficient. **FDN 8** and **FDN 16** show seconds (~1.7 s at the default, up to ~29.8 s at the top). **Spring** stops the knob at 0.95. On **Reverse**, Decay is the level of the reversed grain, not its duration; the knob stops at 0.99. |
| **Mix**   | 0 to 100%   | 30%     | Wet against dry.                                                                                                                                                                                                                                                                                                                                            |
| **Pre**   | 0 to 500 ms | 15 ms   | Delays the start of the reverb, including on **Spring**. Grey on **Reverse**.                                                                                                                                                                                                                                                                               |
| **Width** | 0 to 100%   | 50%     | Stereo width. The knob travels 0 to 2; the readout is that value as a percentage of 2. Grey on **Reverse** (the build-up is mono).                                                                                                                                                                                                                          |
| **E/L**   | 0 to 100%   | 40%     | Early reflections against the tank. 0% is all early, 100% is all tank. Grey on **Spring** and **Reverse**.                                                                                                                                                                                                                                                  |

On **Plate**, the early-reflection spacing starts at the default **Size** of 75%. Resetting the
device restores that spacing.

## Sections

A row of section chips sits under **Core**: **Tone**, **Decay EQ**, **Shimmer**, **Motion**, and
**Advanced**. Only the chosen section's controls are shown; **Tone** opens first. **Advanced** opens
a card titled **Character**.

## Tone

| Control     | Range         | Default | What it does                                                                                                                                  |
| ----------- | ------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **Hi Cut**  | 1.0k to 20.0k | 12.0k   | Low-pass on the wet signal, before Mix. The dry path is unfiltered. Above 1 kHz the readout is in kHz to one decimal, for example `12.0 kHz`. |
| **Lo Cut**  | 20 to 1000 Hz | 80 Hz   | High-pass on the wet signal, before Mix. The dry path is unfiltered.                                                                          |
| **Damp**    | 0 to 100%     | 30%     | High frequencies die faster in the tail as you raise it. Grey on **Reverse**. **Spring** stops the knob just shy of the top.                  |
| **Diffuse** | 0 to 100%     | 75%     | Spreads the incoming sound before the tank. Grey on **FDN 8**, **FDN 16**, and **Reverse**.                                                   |

## Decay EQ

Selecting **Decay EQ** opens the six-band card and draws the same curve on **Tail view**. The
overlay has six nodes at 100 Hz, 400 Hz, 1.2 kHz, 3.5 kHz, 8 kHz, and 12 kHz, and the card lists the
same bands as **LF**, **LM**, **Mid**, **UM**, **HF**, and **Air**. Each node is a multiplier on
that band's decay, from 0.25× at the bottom to 4.0× at the top. Centre (1.0×) is the base decay —
the default for every band, and the setting that leaves that band alone.

The overlay is a view. Switching to another section hides it without flattening the curve.

Decay EQ is relative to what the tail already loses on each pass. It does nothing while **Freeze**
is on (there is no decay to multiply). On **Plate** it also does nothing at **Decay** 0.999 or
above — turn Decay down to use it. On **Reverse** the section still opens the overlay, and the
nodes draw and refuse to move.

The card also holds the **Freeze** chip:

| Control    | Range    | Default | What it does                                                             |
| ---------- | -------- | ------- | ------------------------------------------------------------------------ |
| **Freeze** | On / Off | Off     | Holds the tank at full sustain and closes the input. Grey off **Plate**. |

## Shimmer

The **Shimmer** section holds the **Shimmer** chip. **Amount** and **Pitch** appear below it while
**Shimmer** is on.

| Control     | Range                  | Default    | What it does                                     |
| ----------- | ---------------------- | ---------- | ------------------------------------------------ |
| **Shimmer** | On / Off               | Off        | A pitch shifter in the loop. Grey off **Plate**. |
| **Amount**  | 0 to 100%              | 20%        | How much shimmer. Shown while **Shimmer** is on. |
| **Pitch**   | **Fifth** / **Octave** | **Octave** | Interval. Shown while **Shimmer** is on.         |

On **Plate**, **Freeze** silences shimmer in the tank while keeping the **Shimmer** setting. If
**Shimmer** is on, it resumes automatically when you turn **Freeze** off.

## Motion

| Control   | Range         | Default | What it does                                                                                          |
| --------- | ------------- | ------- | ----------------------------------------------------------------------------------------------------- |
| **Rate**  | 0.1 to 5.0 Hz | 1.0 Hz  | Modulation speed. Grey on **FDN 8**, **FDN 16**, **Spring**, and **Reverse**.                         |
| **Depth** | 0 to 100%     | 30%     | Modulation amount. Grey on **Reverse**. **Freeze** on **Plate** also holds depth at 0 while it is on. |

## Advanced

The **Advanced** section opens a card titled **Character**.

| Control                 | Range                  | Default    | What it does                                                                                                                                     |
| ----------------------- | ---------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Gravity**             | −1.00 to +1.00         | +0.50      | Changes how the plate tank rings. Grey off **Plate**.                                                                                            |
| **Vintage**             | **Modern · 80s · 70s** | **Modern** | Output colour. **80s** and **70s** change bandwidth and noise on the whole output, not only the wet. The knob snaps to the three chips below it. |
| **Density**             | 0 to 100%              | 100%       | How tightly the plate tank is coupled. Grey off **Plate**.                                                                                       |
| **Saturation**          | On / Off               | Off        | Saturator in the reverb loop. Grey on **Spring** and **Reverse**. Live on **Plate** and on **FDN 8** / **FDN 16**.                               |
| **Tanh · Cheby · Clip** | those three            | **Tanh**   | Curve. Shown while **Saturation** is on. Live on **Plate** only.                                                                                 |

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

**Tail view** and **Quick read** are on the **Reverb** tab.

| Readout        | Shows                                                                                                                                                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Core knobs** | **Size**, **Decay**, **Mix**, **Pre**, **Width**, and **E/L** on their knobs. **Decay** shows a coefficient, or seconds on **FDN 8** / **FDN 16**.                                                                                 |
| **Tail view**  | Illustrative picture driven by **Decay** and **Damp**, not a live meter of the audio. Shows the **Decay EQ** curve when that section is open.                                                                                      |
| **Quick read** | The selected algorithm's badge, the same values as **Hi Cut**, **Lo Cut**, **Damp**, and **Gravity**, and status lights for **Freeze** and **Shimmer**. **Shimmer** reads **Shimmer inactive** while the algorithm cannot hear it. |

## Automation and control

These panel controls have automation lanes. The lane uses the longer name where the two differ:

| On the panel   | In automation lanes               |
| -------------- | --------------------------------- |
| **Mix**        | Mix                               |
| **Decay**      | Decay                             |
| **Damp**       | Damping                           |
| **Pre**        | Pre-Delay                         |
| **Size**       | Size                              |
| **Rate**       | Mod Rate                          |
| **Depth**      | Mod Depth                         |
| **Diffuse**    | Diffusion                         |
| **Hi Cut**     | High Cut                          |
| **Lo Cut**     | Low Cut                           |
| **Width**      | Width                             |
| **Freeze**     | Freeze                            |
| **Shimmer**    | Shimmer                           |
| **Amount**     | Shimmer Amount                    |
| **Gravity**    | Gravity                           |
| **E/L**        | Early/Late                        |
| **Density**    | Density                           |
| Decay EQ nodes | Decay EQ LF, LM, Mid, UM, HF, Air |

**Pitch**, **Saturation**, the saturation curve, **Algorithm**, and **Vintage** do not appear as
lanes. Neither do the presets, the tabs, the **Signal flow** diagram, or the **Impulse Response**
browser. Selecting **Decay EQ** is not a parameter, but its six band sliders are listed above.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
