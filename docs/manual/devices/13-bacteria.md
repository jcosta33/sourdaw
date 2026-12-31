# Bacteria — Creative multi-FX

Bacteria is a multi-band mangler: distortion, filter, chorus, phaser, granular, spectral blur,
frequency shift, lo-fi, and a body stage, split across up to six bands. Add it when a track needs
texture, not a single dedicated compressor or reverb.

The window's title row reads **Bacteria** and holds the preset name with previous and next
arrows, **Presets**, **Bypass**, and the tabs **Signal**, **Motion**, and **Shapes**. The panel
opens on **Signal**.

**Type** Audio effect · **Category** Creative FX · **Load from** Sidebar → Effects → Bacteria

The Effects card reads **Multi-band mangler · Distortion · Granular · Spectral**.

## At a glance

- Three tabs: **Signal**, **Motion**, **Shapes**.
- **Signal** holds the band chips, **Input**, **Output**, **Mix**, the selected band's chosen
  module, the crossover, the routing, and the meters.
- **Motion** holds the morph pad, the modulation settings, and the source dock.
- Up to six bands, with serial, parallel, and mid-side routing.

## First moves

1. Add Bacteria to a track and play material through it.
2. Open **Presets** and select a preset, step with the arrows, or stay on **Init**.
3. If starting from **Init**, on **Signal** choose the **Drive** module chip, press the **Drive**
   key below it so its lamp lights, then turn the **Drive** knob.
4. In **Crossover controls**, choose more bands, then select the routing under **Routing mode**.

A new device is one band, serial, with the Mix knob at 1 and Input and Output at 0 dB.
Modules start off.
**Bypass** is stored with the project. While it is on, the source passes through.

## Tabs

| Tab        | What you get                                                                                                            |
| ---------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Signal** | Band chips, gain staging, the chosen module, crossover, band cards, signal petri, routing, meters                       |
| **Motion** | Morph field, snapshots, current broth, performance cluster, crosshair offsets, motion core, bench controls, source dock |
| **Shapes** | Drive curve, Drawn LFO, Step pattern, Spectral gate                                                                     |

The band chips select which band the chosen module edits. Selection stays with the session.
The LED beside the chips names the active module.

## Presets list

**Presets** in the title row opens the factory presets. **Search presets** filters by name or
category, and the category chips narrow the list. Selecting a row replaces the whole patch,
including band count, routing and enabled modules, and leaves the list open. The title row shows
the current preset name. The arrows beside the name load the previous or next preset.

Category chips are **All**, **Saturation**, **Destruction**, **Filter**, **Granular**,
**Spectral**, **Lo-Fi**, **Creative**, and **Performance**.

## Motion

### Morph field

Heading **Morph field**, badge **A/B/C/D**. Drag the pad crosshair. Corners are labelled **A**,
**B**, **C**, and **D**. Under the pad, **Snap A** … **Snap D** show those names.

| Control | Range  | Default | What it does                         |
| ------- | ------ | ------- | ------------------------------------ |
| Pad     | 0–1    | centre  | Writes **X** and **Y**.              |
| **X**   | 0 to 1 | 0.5     | Same value as the pad, left to right |
| **Y**   | 0 to 1 | 0.5     | Same value as the pad, bottom to top |

> [!WARNING]
> **Capture all four corners.** A new device stores empty corners. Click **Capture** on each **Snap
> A**–**D** card to store the current numeric settings for global controls and every active band.
> A corner leaves out each band's **Body** choice and drive curve. The pad and **X** / **Y**
> interpolate settings held by all four corners and send them to the audio engine; a setting missing
> from any corner does not move.

### Current broth

Heading **Current broth**. Spectrum and crossover map for the live band count. Click a band on the
map to select it. Drag a split to move that corner. The badge is the global routing word, with the
hyphen dropped (`serial`, `parallel`, `mid side`).

### Performance cluster

Heading **Performance cluster**, badge **8 slots**.

| Control           | Range  | Default | What it does      |
| ----------------- | ------ | ------- | ----------------- |
| **Macro 1**–**8** | 0 to 1 | 0.5     | Performance knobs |

**Macro 1**–**4** can be selected as sources in **Source dock**, further down this tab.
**Macro 5**–**8** are not offered in the dock. A macro can affect a target through a route.
The audible result depends on the target and its settings.

### Motion core

Heading **Motion core**.

| Control                                     | Range         | Default | What it does |
| ------------------------------------------- | ------------- | ------- | ------------ |
| **LFO 1**                                   | 0.01 to 40 Hz | 2 Hz    | LFO 1 rate   |
| **Amt 1**                                   | 0 to 1        | 0.5     | LFO 1 amount |
| **LFO 2**                                   | 0.01 to 40 Hz | 0.5 Hz  | LFO 2 rate   |
| **Amt 2**                                   | 0 to 1        | 0.5     | LFO 2 amount |
| **LFO1 Sin** **Tri** **Saw** **Sq** **S&H** | those five    | **Sin** | LFO 1 shape  |
| **LFO2 Sin** **Tri** **Saw** **Sq** **S&H** | those five    | **Tri** | LFO 2 shape  |

### Bench controls

Heading **Bench controls**.

| Control     | Range         | Default | What it does              |
| ----------- | ------------- | ------- | ------------------------- |
| **Env Atk** | 0.1 to 100 ms | 5 ms    | Envelope-follower attack  |
| **Env Rel** | 1 to 2000 ms  | 200 ms  | Envelope-follower release |
| **Steps**   | 1 to 32       | 16      | Step-seq length           |
| **Step Hz** | 0.5 to 32 Hz  | 4 Hz    | Step-seq rate             |
| **Sigma**   | 1 to 30       | 10      | Lorenz sigma              |
| **Rho**     | 1 to 50       | 28      | Lorenz rho                |
| **Beta**    | 0.1 to 10     | 2.667   | Lorenz beta               |
| **Speed**   | 0.01 to 10    | 1       | Lorenz speed              |

**Motion core** and **Bench controls** set source values. Route a source in **Source dock** to
apply it to a target. The audible result depends on the target and its settings.

### Source dock

Heading **Source dock**. Pills: **LFO 1**, **LFO 2**, **Env Follow**, **Lorenz**, **Step Seq**,
**Macro 1**–**4**.

Choose **Modulation source** and **Modulation target**, set the depth from −100% to +100%,
and click **Add**. Targets include **Master Mix** and each active band's **Drive** and
**Cutoff**. Click **×** on an active assignment row to remove it. Adding a route is one undo step,
and so is removing one. Bacteria holds at most 64 routes.
Source activity alone does not establish an audible change. Check the target and listen to the
result.

## Signal: gain staging

The global **Input**, **Output**, and **Mix** controls sit under the band chips on **Signal**. The
dry tap is taken before **Input**. At an effective Mix of 0, neither trim changes the original dry
signal, which is delay-aligned. A Master Mix modulation route can offset the knob value.

| Control    | Range         | Default | What it does                                        |
| ---------- | ------------- | ------- | --------------------------------------------------- |
| **Input**  | −24 to +24 dB | 0 dB    | Gain into the wet processing path                   |
| **Output** | −24 to +24 dB | 0 dB    | Gain on the wet path before Mix                     |
| **Mix**    | 0 to 1        | 1       | Dry/wet blend. An effective value of 1 is fully wet |

**Band energy** in the footer shows per-band level, **B1** … with a dB readout.

## Signal: bands

Choose a band chip, then a module chip: **Drive**, **Filter**, **Chorus**, **Phaser**,
**Granular**, **Spectral**, **Shift**, **Lo-Fi**, or **Body**. The chosen module is drawn below the
chips:

1. A key with the module's name and a lamp, then **Band N**. Press the key to turn the module on or
   off for that band. All modules start off. **Granular** and **Spectral** also have **Freeze** at
   the right end of this row.
2. One line of keys for the type, on **Drive**, **Filter**, and **Body**.
3. The module's knobs, each with its name and value under it.

A knob that the chosen type, body or **Freeze** does not use stays in place, dimmed. It can still be
set, and it says what it needs.

The picture beside the controls, or above them in a narrow window, shows what the module does with its
settings, drawn from the settings and not measured. It leaves out **Mix**, **Feedback**, **Spread**,
**Codec**, the filter's envelope and Drive's **Rate divide**, and shows **Offset** and **Pitch** only
where they shorten a grain. Above a **Rate** of about 8 Hz, **Chorus** and **Phaser** draw no more
cycles.

One knob drag is one undo step. Pressing the module key, a type key, **Freeze**, or **Bypass** is one
undo step each. Pressing the type that is already chosen changes nothing.

### Drive

Types: **Soft clip**, **Hard clip**, **Foldback**, **Wavefold**, **Bitcrush**, **Tube**,
**Breakdown**, **Smudge**, **Custom**. Default **Soft clip**.

| Control         | Range          | Default | What it does                                                        |
| --------------- | -------------- | ------- | ------------------------------------------------------------------- |
| **Drive** key   | on / off       | off     | Runs distortion on this band                                        |
| **Drive**       | 0 to 100%      | 25%     | How hard the shaper is pushed                                       |
| **Asymmetry**   | −100% to +100% | 0%      | Positive vs negative half                                           |
| **Threshold**   | 10% to 100%    | 70%     | Foldback threshold. Used by **Foldback** only                       |
| **Bits**        | 1 to 24        | 16      | Bit depth for **Bitcrush**. **Lo-Fi** uses the same value           |
| **Rate divide** | 1× to 64×      | 1×      | Sample-rate divider for **Bitcrush**. **Lo-Fi** uses the same value |
| **Bias**        | 0 to 100%      | 50%     | Tube bias. Used by **Tube** only                                    |

> [!WARNING]
> **Not yet active.** **Breakdown** is in the type row but still sounds like **Soft clip**. Existing
> projects keep their saved breakdown depth values, though the inert control is no longer shown.
> [#2392](https://github.com/jcosta33/sourdaw/issues/2392)

**Custom** shapes the band with the **Drive curve** drawn for it on **Shapes**. Until that band has a
drawn curve, **Custom** sounds like **Soft clip**.

### Filter

Types: **Lowpass**, **Highpass**, **Bandpass**, **Notch**, **Formant**, **Comb**. Default
**Lowpass**.

| Control        | Range           | Default | What it does                 |
| -------------- | --------------- | ------- | ---------------------------- |
| **Filter** key | on / off        | off     | Runs the filter on this band |
| **Cutoff**     | 20 Hz to 20 kHz | 8 kHz   | Corner or centre, by type    |
| **Resonance**  | 0 to 100%       | 30%     | Resonance                    |
| **Envelope**   | −100% to +100%  | 0%      | Envelope amount onto cutoff  |
| **Attack**     | 0.1 to 500 ms   | 5 ms    | Filter envelope attack       |
| **Release**    | 1 ms to 5 s     | 200 ms  | Filter envelope release      |

**Comb** does not use **Envelope**, **Attack**, or **Release**.

### Chorus

| Control        | Range          | Default | What it does             |
| -------------- | -------------- | ------- | ------------------------ |
| **Chorus** key | on / off       | off     | Runs chorus on this band |
| **Rate**       | 0.01 to 20 Hz  | 1.5 Hz  | LFO rate                 |
| **Depth**      | 0 to 100%      | 40%     | Modulation depth         |
| **Feedback**   | −100% to +100% | +20%    | Feedback                 |
| **Mix**        | 0 to 100%      | 50%     | Module dry/wet           |

### Phaser

| Control        | Range          | Default | What it does             |
| -------------- | -------------- | ------- | ------------------------ |
| **Phaser** key | on / off       | off     | Runs phaser on this band |
| **Rate**       | 0.01 to 10 Hz  | 0.5 Hz  | Sweep rate               |
| **Depth**      | 0 to 100%      | 70%     | Sweep depth              |
| **Feedback**   | −100% to +100% | +50%    | Feedback                 |
| **Mix**        | 0 to 100%      | 50%     | Module dry/wet           |

### Granular

| Control          | Range         | Default | What it does               |
| ---------------- | ------------- | ------- | -------------------------- |
| **Granular** key | on / off      | off     | Runs granular on this band |
| **Freeze**       | on / off      | off     | Holds the grain buffer     |
| **Size**         | 10 to 500 ms  | 80 ms   | Grain length               |
| **Density**      | 1 to 100 /s   | 15 /s   | Grains per second          |
| **Offset**       | 0 ms to 2 s   | 100 ms  | Position in the buffer     |
| **Pitch**        | −24 to +24 st | 0 st    | Grain transpose            |
| **Mix**          | 0 to 100%     | 50%     | Module dry/wet             |

An info icon beside **Offset** says when wet grains can run out of recorded audio.

### Spectral

| Control          | Range     | Default | What it does             |
| ---------------- | --------- | ------- | ------------------------ |
| **Spectral** key | on / off  | off     | Runs spectral processing |
| **Freeze**       | on / off  | off     | Holds the spectrum       |
| **Blur**         | 0 to 100% | 50%     | Spectral smear           |
| **Mix**          | 0 to 100% | 50%     | Module dry/wet           |

**Blur** needs **Freeze** off.

### Shift

| Control       | Range            | Default | What it does         |
| ------------- | ---------------- | ------- | -------------------- |
| **Shift** key | on / off         | off     | Runs frequency shift |
| **Shift**     | −1 kHz to +1 kHz | 0 Hz    | Offset in hertz      |
| **Mix**       | 0 to 100%        | 50%     | Module dry/wet       |

### Lo-Fi

| Control         | Range     | Default | What it does                                                             |
| --------------- | --------- | ------- | ------------------------------------------------------------------------ |
| **Lo-Fi** key   | on / off  | off     | Runs lo-fi on this band                                                  |
| **Amount**      | 0 to 100% | 0%      | Degradation amount                                                       |
| **Codec**       | 0 to 100% | 0%      | Codec artefact                                                           |
| **Bits**        | 1 to 24   | 16      | The same value as in **Drive**. For Lo-Fi, needs some **Amount**         |
| **Rate divide** | 1× to 64× | 1×      | The same value as in **Drive**. For Lo-Fi, needs **Amount** or **Codec** |

### Body

| Control      | Range                              | Default | What it does                           |
| ------------ | ---------------------------------- | ------- | -------------------------------------- |
| **Body** key | on / off                           | off     | Runs the selected body on this band    |
| Type keys    | None, Ceramic, Wood, Metal, Spring | None    | Chooses the resonant body              |
| **Mix**      | 0 to 100%                          | 30%     | Blends dry and body sound              |
| **Spread**   | 0 to 100%                          | 50%     | Widens the wet signal's stereo content |

**Mix** and **Spread** need a body other than **None**.

Choose a body as well as turning the stage on; **None** passes the signal through unchanged.
Ceramic, Wood and Metal have short resonant responses. Spring has its own dispersive chirp and
feedback tail, lasting substantially longer than Metal. It is a fixed, stylized spring character,
not an emulation of a particular physical tank, and adds no extra controls. The bodies target
matched broadband energy at 48 kHz, but resonant material and increased Spread can still get louder.

Body choices belong to each band and follow undo, redo and the saved device parameters. Changing
between bodies keeps their current input history; choosing None and then a body starts it fresh.
Re-enabling a skipped, muted or bypassed Spring starts fresh too, so an old frozen tail does not
reappear. A normal transport stop leaves the effect tail free to decay.

## Signal: crossover

### Crossover tray

Heading **Crossover tray**, badge **N bands**. Same analyser and split map as **Current broth**.
**Band cards** sit under it: **Band 1** …, **S** / **M**, module dots (**DST**, **FLT**, **CHR**,
**GRN**, **SPC**, **FSH**, **PHS**, **LFI**, **BDY**), and a gain knob.

| Control   | Range         | Default | What it does                         |
| --------- | ------------- | ------- | ------------------------------------ |
| **S**     | on / off      | off     | Solo this band                       |
| **M**     | on / off      | off     | Mute this band                       |
| Band gain | −24 to +24 dB | 0 dB    | Level of that band after its modules |

The LED on the card row prints the crossover mode (`lr4` or `linear-phase`).

### Crossover controls

Heading **Crossover controls**.

| Control                                 | Range      | Default   | What it does            |
| --------------------------------------- | ---------- | --------- | ----------------------- |
| **1 band** … **6 bands**                | 1 to 6     | 1 band    | How many lanes are live |
| **12 dB** **24 dB** **36 dB** **48 dB** | those four | **24 dB** | Crossover slope         |
| **LR4** / **Linear**                    | those two  | **LR4**   | Crossover flavour       |

To use the crossover, select **Parallel** under **Routing mode** and choose at least two
bands here. The slope chips select a setting of 12, 24, 36, or 48 dB per octave. **LR4** selects
a minimum-phase crossover. **Linear** selects a linear-phase crossover. In Parallel, Linear adds
63 samples of crossover delay for each split. Its short filters can give weak separation at low
cutoff frequencies. Content can also appear in an unexpected band. For example, low-frequency
content can land predominantly in the higher band.

Corners used as the count grows: 200 Hz, 800 Hz, 2500 Hz, 6000 Hz, 12 kHz. Each is 20 Hz to
20 kHz.

To move a corner, drag its split on the map. It stops at the splits beside it, and the two can share
a frequency; drag down from there to move the lower one, up to move the upper one. A higher corner
that the band count hides moves along when pushed. One drag is one undo step, and **Escape** during
the drag gives it up. A saved project whose corners are out of order shows the corners that play.

Choosing a band count, a slope, **LR4** or **Linear**, or a **Routing mode** is one undo step each.
Pressing the one already chosen changes nothing.

## Signal: routing

### Signal petri

Heading **Signal petri**. The diagram shows the selected global signal path and the enabled effects
in processing order. Bypassed serial bands and silent parallel or mid-side paths are labeled. In
mid-side mode, one band leaves the side direct; bands beyond the first two are unused. Solo is ignored
in mid-side mode. The diagram is not a graph you rewire by dragging.

### Routing mode

Heading **Routing mode**.

| Control                              | Range       | Default    | What it does               |
| ------------------------------------ | ----------- | ---------- | -------------------------- |
| **Serial** **Parallel** **Mid/side** | those three | **Serial** | How the live bands combine |

### Lane overrides

Heading **Lane overrides**, marked **Stored only**. One row per configured band: **Band 1** … with **serial**, **parallel**, and
**M/S**. Default per band is **serial**.

> [!WARNING]
> **Not yet active.** The per-band chips remember **serial** / **parallel** / **M/S** and do not
> override **Routing mode**. Global **Serial** / **Parallel** / **Mid/side** still combine the live
> bands.
> [#2401](https://github.com/jcosta33/sourdaw/issues/2401)

## Shapes

### Drive curve

Heading **Drive curve**, with **Band N** at its right when there is more than one band. It is the
curve that the selected band's **Drive** plays when its type is **Custom**, and an info icon beside
the heading says so.

The curve runs between two fixed end points and is bent by two handles. Its width is the level after
**Drive**, up to 2.5 times full scale either way, and its height is the level the curve gives it.
The curve's level at silence is taken off what comes out, so silence stays silent. Louder input stays
at the end points. **Drive**, asymmetry and **Mix** aren't part of the picture. The dashed line marks
where the curve's height equals the level after **Drive**.

Before you draw a curve, the line is **Soft clip**, which is what **Custom** plays then. The handles
stand where the curve comes closest to it, so a first small move changes the sound only a little.

Drag a handle with the mouse; the change is made when you let go. Where the handles lie on top of each
other, the drag takes one of them, and the other is free once it has moved away. From the keyboard,
**Tab** to a handle and use the arrows: left and right move its input level, up and down its output
level, by 2% (10% with **Shift**). The change is made when you let go of the key or leave the handle,
and **Escape** before that drops it.

To go back to **Soft clip**, double-click anywhere on the curve, or press **Delete** or **Backspace**
on a handle. On a focused handle those keys never delete anything in the arrangement.

Each band has its own curve. It saves with the project, and one drag, one held key or one reset is one
undo step.

### Drawn LFO, Step pattern, Spectral gate

Headings **Drawn LFO**, **Step pattern** (with **N steps** at its right), **Spectral gate**.
An info icon beside each heading says that the drawing doesn't change the sound yet and isn't kept.

> [!WARNING]
> **Not yet active.** These three editors draw, but the strokes do not save and do not reach the
> sound. **Step pattern**'s step count follows **Steps**; the drawn values do not.
> [#2390](https://github.com/jcosta33/sourdaw/issues/2390)

A fresh instance has zero-valued **Step Seq** steps. Adding an assignment alone will not create
a modulation pattern. The current **Step pattern** grid cannot write step values.

## Meters and readouts

Footer tiles:

| Tile            | Shows                        |
| --------------- | ---------------------------- |
| **Input**       | Input level, dB              |
| **Output**      | Output level, dB             |
| **Latency**     | Device latency, `N smp`      |
| **Active band** | `B1` … for the selected band |
| **Band energy** | Per-band meters              |

The band-chip row names the active module. The tiles and band meters sit at the foot of
**Signal**. When nothing feeds Bacteria, **Input**, **Output** and the band meters read −100 dB,
their reading for silence.

## Presets

Factory presets are under **Presets** in the title row. Loading one replaces the whole patch,
including band count, routing, and which modules are on.

The selected tab, the module chip, and the selected band are not saved with the project.

## Automation and control

Automation lanes save with the project. **Bands** and **XOver Mode** are panel choices and
cannot be automated because they can change processing latency.

The available automation lanes are listed below.

Mix, Input, Output, XOver 1–5, Slope, Dist Mode, Drive, Asymmetry, Fold Thresh,
Bit Depth, SR Reduce, Filter Mode, Cutoff, Resonance, Env Amount, Chorus Rate, Chorus
Depth, Chorus FB, Chorus Mix, Phaser Rate, Phaser Depth, Phaser FB, Phaser Mix, Grain Size,
Density, Position, Grain Pitch, Grain Mix, Spec Blur, Spec Mix, Freq Shift, Shift Mix, Lo-Fi,
Codec, Body Mix, Separation, Macro 1–8, LFO 1 Rate, LFO 1 Shape, LFO 1 Amt, LFO 2
Rate, LFO 2 Shape, LFO 2 Amt, Env Atk, Env Rel, Band Gain.

The list has one Drive, Cutoff, and so on — not one per band. Drawing a lane moves every live
band's copy of that control.

**Bypass** saves with the project and is not an automation lane.

**Morph X** and **Morph Y** are panel controls and are not listed as automation lanes. Macro
lanes need a routed target to affect the sound.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
