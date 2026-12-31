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
- **Signal** holds one row of settings for the split, the signal path with each band's **S**,
  **M** and gain, **Input**, **Mix** and **Output**, the chosen module of the chosen band, and what
  moves that band.
- **Motion** holds the morph pad, the modulation settings, and the source dock.
- Up to six bands, with serial, parallel, and mid-side routing.

## First moves

1. Add Bacteria to a track and play material through it.
2. Open **Presets** and select a preset, step with the arrows, or stay on **Init**.
3. If starting from **Init**, on **Signal** press **Drive** in the lane of **Band 1**, press the
   **Drive** key below the path so its lamp lights, then turn the **Drive** knob.
4. In the top row, choose more **Bands**, then the routing.

A new device is one band, serial, with the Mix knob at 1 and Input and Output at 0 dB.
Modules start off.
**Bypass** is stored with the project. While it is on, the source passes through.

## Tabs

| Tab        | What you get                                                                                                            |
| ---------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Signal** | Split settings, signal path, band strips, Input, Mix and Output, the chosen module, what moves the band                 |
| **Motion** | Morph field, snapshots, current broth, performance cluster, crosshair offsets, motion core, bench controls, source dock |
| **Shapes** | Drive curve, Drawn LFO, Step pattern, Spectral gate                                                                     |

Pressing a lane in the signal path chooses the band that the module below edits. Selection stays
with the session.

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
and so is removing one. Bacteria holds at most 64 routes; with all of them in use, **Add** is dimmed
and says so.
Source activity alone does not establish an audible change. Check the target and listen to the
result.

## Signal: gain staging

The global **Input**, **Mix**, and **Output** controls stand at the right of the signal path, or
below it in a narrow window. The
dry tap is taken before **Input**. At an effective Mix of 0, neither trim changes the original dry
signal, which is delay-aligned. A Master Mix modulation route can offset the knob value.

| Control    | Range         | Default | What it does                                        |
| ---------- | ------------- | ------- | --------------------------------------------------- |
| **Input**  | −24 to +24 dB | 0 dB    | Gain into the wet processing path                   |
| **Output** | −24 to +24 dB | 0 dB    | Gain on the wet path before Mix                     |
| **Mix**    | 0 to 1        | 1       | Dry/wet blend. An effective value of 1 is fully wet |

One drag of **Input** or **Output** is one undo step.

## Signal: bands

Press a module in a band's lane: **Drive**, **Filter**, **Chorus**, **Phaser**, **Granular**,
**Spectral**, **Shift**, **Lo-Fi**, or **Body**. The chosen module is drawn below the signal path:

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
cycles. The **Drive** curve always fills the box, so it doesn't show output level. Modulation and
macros don't move the picture. Where many **Comb** teeth crowd together, fewer are drawn than there
are.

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

An info icon appears beside **Offset** when wet grains can run out of recorded audio.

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

## Signal: signal path

The signal path stands under the top row of **Signal**. It has one lane for each live
band, named **Band 1** …, with the nine modules in the order they run. A module that is on shows a
picture of its settings. One that is off shows a ring. A dot on a picture's corner means a
modulation route moves that module: **Drive** or **Cutoff**.

The strand through a lane is thicker the louder the band, and the lane says its level, or **Muted**,
**Off**, or **Not used**. The pictures of a lane that does not play are grey.

- Press a lane's name to choose the band. Press a module to choose the band and the module.
- One Tab stop covers the lanes. The arrow keys move between names and modules, and **Home** and
  **End** go to the ends of a lane.

In **Serial** the end of each lane leads to the start of the next. A band that is muted, or off
because another is soloed, still passes the signal on unchanged: its lane says **Muted** or **Off**,
and its strand is as thick as the signal going through it. In **Mid/side**, **Band 1** is the
mid and **Band 2** the side; with one band it says **Side passes direct**, and where a band is soloed
it says **Solo ignored in M/S**. In **Parallel** the crossover stands at the left, 20 Hz at the top
and 20 kHz at the bottom, with a handle for each corner. A press on a band's area chooses that band.
Moving a corner is described under **Signal: crossover**.

In a narrow window the path shows only the chosen band's lane, with its modules in a row of five
over a row of four, or three rows of three when narrower, and, in **Parallel**, the crossover above.
The **Band** keys over the path choose which band.

### Band strips

Each band has a strip level with its lane: **S**, **M**, a gain knob and its value. In a narrow
window the chosen band's strip stands under the path.

| Control   | Range         | Default | What it does                         |
| --------- | ------------- | ------- | ------------------------------------ |
| **S**     | on / off      | off     | Solo this band                       |
| **M**     | on / off      | off     | Mute this band                       |
| Band gain | −24 to +24 dB | 0 dB    | Level of that band after its modules |

One press of **S** or **M**, and one drag of the gain, is one undo step. In **Mid/side**, **S** is
dimmed because it has no effect there, and the strips of bands past 2 say
**Mid/side uses bands 1 and 2**.

## Signal: crossover

The top row holds these after the routing choice.

| Control                               | Range      | Default | What it does            |
| ------------------------------------- | ---------- | ------- | ----------------------- |
| **Bands** **1** … **6**               | 1 to 6     | 1       | How many lanes are live |
| **Slope** **12** **24** **36** **48** | those four | **24**  | Slope in dB per octave  |
| **LR4** / **Linear**                  | those two  | **LR4** | Crossover flavour       |

To use the crossover, choose **Parallel** and at least two bands. Until then **Slope** and the type
are dimmed and say why. **LR4** selects a minimum-phase crossover. **Linear** selects a linear-phase crossover. In Parallel, Linear adds
63 samples of crossover delay for each split. Its short filters can give weak separation at low
cutoff frequencies. Content can also appear in an unexpected band. For example, low-frequency
content can land predominantly in the higher band.

Corners used as the count grows: 200 Hz, 800 Hz, 2500 Hz, 6000 Hz, 12 kHz. Each is 20 Hz to
20 kHz.

To move a corner, drag its handle in the signal path: down for a higher frequency, up for a lower
one. It stops at the corners beside it, and two can share a frequency; from there, drag up to move
the lower one and down to move the upper one. A higher corner that the band count hides moves along
when pushed. One drag is one undo step, **Escape** during the drag gives it up, and a drag that ends
where it began changes nothing.

From the keyboard, **Tab** to a handle. **↑** and **→** raise the frequency and **↓** and **←** lower
it, a semitone each and finer with **Shift**; **Home** and **End** take it as far as its neighbours
allow. Each press is one undo step.

The split on **Motion**'s map moves the same corners: drag it left or right. A saved project whose
corners are out of order shows the corners that play.

Choosing a band count, a slope, **LR4** or **Linear**, or a routing under **Routing** is one undo step each.
Pressing the one already chosen changes nothing.

## Signal: routing

### Routing

The first choice of the top row.

| Control                              | Range       | Default    | What it does               |
| ------------------------------------ | ----------- | ---------- | -------------------------- |
| **Serial** **Parallel** **Mid/side** | those three | **Serial** | How the live bands combine |

### Band routing

**Band N routing**, beside the module of the chosen band: **Serial**, **Parallel**, and
**Mid/side**. Default per band is **Serial**.

> [!WARNING]
> **Not yet active.** A band's own routing is saved and doesn't change the sound yet, as its info
> icon says. The routing in the top row still combines the live bands.
> [#2401](https://github.com/jcosta33/sourdaw/issues/2401)

## Signal: moving the chosen band

**Moving band N** lists every modulation route into the chosen band: the source, **to**, **Drive**,
**Cutoff** or **Gain**, and the depth in percent. With none it says **Nothing yet**. The **×** on a
row removes that route, as one undo step.

**Add** opens **Motion** at **Source dock**, with the chosen band as the target: its **Cutoff** while
**Filter** is chosen, otherwise its **Drive**. Choose the source and depth there, then press **Add**.
The route you add is one undo step.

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

The top row of **Signal** ends with three readings.

| Reading     | Shows                     |
| ----------- | ------------------------- |
| **In**      | Input level, dB           |
| **Out**     | Output level, dB          |
| **Latency** | Device latency in samples |

Silence reads **−∞ dB**. Each band's level is the thickness of its strand and the words in its lane.
When nothing feeds Bacteria, **In**, **Out** and the bands fall to silence.

## Presets

Factory presets are under **Presets** in the title row. Loading one replaces the whole patch,
including band count, routing, and which modules are on.

The selected tab, the chosen module, and the chosen band are not saved with the project.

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
