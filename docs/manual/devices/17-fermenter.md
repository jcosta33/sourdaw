# Fermenter — Synth

Fermenter is a MIDI instrument: wavetable and analog-style oscillators, a filter, envelopes, and
an effects bus on one panel.

**Type** Instrument · **Category** Synth · **Load from** Sidebar → Instruments → Fermenter

The Instruments card reads **Wavetable + VA oscillators · TPT filter · Mod matrix**.

The editor has three columns on wide panels: the inspector on the left, **Preset bench** in the
center, and **Macro rig** on the right. Below the active tab inside the inspector is the **Output**
strip with the active voice count, output meter, and waveform trace.

Each Fermenter on a track keeps its own patch and knobs. A second Fermenter is not a second view of
the first.

## At a glance

- Play MIDI on the track. A fresh Fermenter is patch **Init**, engine **Wavetable**, wave **Saw**.
- Nine direct tabs control what is shown in the inspector: **Oscillator**, **Filter**, **Envelopes**,
  **Modulation**, **Effects**, **Layers**, **Signal Flow**, **Scene Morph**, and **Spectrum**. They
  do not change the patch by themselves.
- **Macro rig** is eight macros plus a pad labelled **Bright** / **Motion**. Moving a macro also
  writes the knobs it is assigned to.

<!-- ac: SPEC-fermenter-ui/AC-001 -->

## First moves

1. Add Fermenter from the Instruments sidebar. It opens on **Oscillator**, patch **Init**.
2. Play a MIDI note on that track.
3. Open **Filter** and drag **Cutoff**.
4. Drag the **Bright** / **Motion** pad if you want a larger move.

## Preset bench

Title **Preset bench**, in the center column on wide panels. Use the **Presets** button in the
header to jump focus directly to it.

The search bar filters by name or tag, with **Previous preset** and **Next preset** buttons beside
it. Category chips are **All**, **My Patches**, **Synth**, **Bass**, **Lead**, **Pad**, **Keys**,
**Strings**, **Drums**, and **FX**. Contextual `#tag` chips appear for factory categories (hidden on
**My Patches**). Search, category, and tag stay with this session. The footer shows the filtered
count (`N presets`).

<!-- ac: SPEC-fermenter-presets/AC-003 -->

## Patch header and Output

The top **Current patch** bar shows the patch name (**Init** on a new device) and a **Modified**
label when the patch differs from the reference patch.

Save, reset to **Init**, and shuffle sit next to the patch name. Shuffle writes a new patch named
**Random**.

The **A** / **B** buttons compare the previous patch and the auditioned preset once you load a
preset from **Preset bench**. The **Presets** button focuses and scrolls to **Preset bench**.

Below the active tab, **Output** shows the active voice count (`N voices`), an output meter, and an
oscilloscope trace.

<!-- ac: SPEC-fermenter-ui/AC-002 -->

## Oscillator

Tab **Oscillator** (default).

The top of the section shows the selected layer cue: **Layer N edit target** (plus **· inactive** if
the selected layer exceeds the current layer count). When multiple layers exist or the selected
layer is inactive, it notes **Patch settings may differ from individual layers**.

Engine chips: **Wavetable**, **Analog**, **FM**, **String**, **Granular**, **Additive**, **Sampler**.
Wave chips: **Sine**, **Saw**, **Square**, **Triangle**. Init is **Wavetable** and **Saw**.

For **Wavetable** and **Analog**, a waveform preview is labelled **Patch waveform model** (or
**Patch waveform model · pulse width not shown** when **Analog** and **Square** are active). Other
engines show **Stored patch waveform setting · model available for Wavetable and Analog** instead of
a preview.

<!-- ac: SPEC-fermenter-virtual-analog/AC-003 -->

| Control    | Range        | Default | What it does                                      |
| ---------- | ------------ | ------- | ------------------------------------------------- |
| **Level**  | 0 to 1       | 0.8     | Oscillator level                                  |
| **Coarse** | −24 to 24    | 0       | Semitones                                         |
| **Fine**   | −100 to 100  | 0       | Cents                                             |
| **PW**     | 0.05 to 0.95 | 0.5     | Pulse width. Only when **Analog** and **Square**. |
| **Noise**  | 0 to 1       | 0       | Noise mix. **White**, **Pink**, **Brown**.        |

<!-- ac: SPEC-fermenter-virtual-analog/AC-002 -->

**Wavetable** and **Analog** show **Voices**, **Detune**, and **Spread** (unison). **FM**,
**String**, **Granular**, **Additive**, and **Sampler** replace that row with the engine's own
controls.

<!-- ac: SPEC-fermenter-wavetable/AC-006 -->

### Unison (Wavetable, Analog)

| Control    | Range    | Default | What it does  |
| ---------- | -------- | ------- | ------------- |
| **Voices** | 1 to 16  | 1       | Unison voices |
| **Detune** | 0 to 100 | 15      | Cents         |
| **Spread** | 0 to 1   | 0.7     | Stereo spread |

### FM Engine

Heading **FM Engine**. Algorithm menu (Init **Stack (4→3→2→1)**). **Op 1**–**Op 4** each have
ratio (0.5× to 16×, Init 1 / 2 / 3 / 4) and level (0 to 1, Init 1.0 / 0.8 / 0.5 / 0.3), plus
**Feedback** (0 to 1, Init 0) and **Depth** (0 to 4, Init 1).

### String Model

Heading **String Model**.

| Control        | Range     | Default | What it does                      |
| -------------- | --------- | ------- | --------------------------------- |
| **Damping**    | 0 to 0.99 | 0.5     | Higher is a darker, shorter pluck |
| **Brightness** | 0.1 to 1  | 0.7     | Brightness of the string          |

<!-- ac: SPEC-fermenter-physical-modeling/AC-004 -->

### Grain Cloud

Heading **Grain Cloud**.

| Control      | Range    | Default | What it does         |
| ------------ | -------- | ------- | -------------------- |
| **Density**  | 1 to 100 | 20      | Grains per second    |
| **Size**     | 5 to 500 | 50      | Grain length (ms)    |
| **Position** | 0 to 1   | 0       | Read position        |
| **Spray**    | 0 to 1   | 0.1     | Position scatter     |
| **Pitch ±**  | 0 to 12  | 0       | Pitch variation (st) |
| **Spread**   | 0 to 1   | 0.5     | Grain pan spread     |

### Additive

Heading **Additive**.

| Control      | Range    | Default | What it does          |
| ------------ | -------- | ------- | --------------------- |
| **Partials** | 1 to 64  | 32      | Number of partials    |
| **Tilt**     | −6 to 6  | 0       | Spectrum tilt (dB)    |
| **Odd**      | 0 to 1   | 0       | Odd-harmonic emphasis |
| **Inharm**   | 0 to 0.1 | 0       | Inharmonicity         |

<!-- ac: SPEC-fermenter-additive/AC-001, SPEC-fermenter-additive/AC-003, SPEC-fermenter-additive/AC-004 -->

### Sampler

Heading **Sampler**. Modes **One-Shot**, **Loop**, **Ping-Pong**. **Start** / **End** 0 to 100%,
Init 0% / 100%.

> [!NOTE]
> **Alpha.** Sampler plays an internal default wave. There is no control on this panel to load your
> own audio.

### Warp / Mod

Heading **Warp / Mod**. **Time-Domain Warp** chips: **Off**, **Sync**, **Quantize**, **Squeeze**,
**Bend**, **Formant**, **Fold**. Init **Off**. **Amount** (0 to 1, default 0) appears when warp is
not **Off**.

**Audio-Rate Mod** chips: **Off**, **Pitch (FM)**, **Amp (AM)**, **Filter**. **Rate** (0 to 5000 Hz)
and **Depth** (0 to 1) appear when the target is not **Off**.

## Filter

Heading **Filter contour**, eyebrow **Tone**. Tab **Filter**.

Model chips: **SVF (Clean)**, **Moog (Warm)**, **Diode (Acid)**, **Formant (Vowel)**,
**MS-20 (Grit)**, **SEM (Cream)**. Init **SVF (Clean)**.

Mode chips **Low Pass**, **High Pass**, **Band Pass**, **Notch** show only for **SVF (Clean)**.
Init **Low Pass**. Other models show a short caption instead of those chips.

| Control    | Range           | Default | What it does                        |
| ---------- | --------------- | ------- | ----------------------------------- |
| **Cutoff** | 20 Hz to 20 kHz | 5000 Hz | Cutoff. Readout uses `Nk` at 1 kHz. |
| **Reso**   | 0.5 to 20       | 1.0     | Resonance                           |
| **Drive**  | 0 to 10         | 0       | Filter drive                        |
| **Env**    | −1 to 1         | 0.5     | Filter envelope amount              |
| **Key**    | 0 to 1          | 0       | Key tracking                        |

Drag the response curve to set **Cutoff** and **Reso**.

## Envelopes

Heading **Envelope and drift**, eyebrow **Motion**. Tab **Envelopes**.

**Envelope** chips **AMP** and **FILTER** choose which ADSR you are editing. That chip stays with
this session; both envelopes still belong to the patch.

| Control | Range (time)  | Init AMP | Init FILTER | What it does |
| ------- | ------------- | -------- | ----------- | ------------ |
| **A**   | 0.001 to 5 s  | 0.01 s   | 0.01 s      | Attack       |
| **D**   | 0.001 to 5 s  | 0.2 s    | 0.3 s       | Decay        |
| **S**   | 0 to 1        | 0.7      | 0           | Sustain      |
| **R**   | 0.001 to 10 s | 0.3 s    | 0.3 s       | Release      |

Double-click **A**, **D**, or **R** jumps to 0.2 s, not the Init times. Double-click **S** jumps to
0.7 on both envelopes.

### LFO

Heading **LFO**. Shape chips print **Sin**, **Tri**, **Saw**, **Squ**. Init **Sin**.

| Control      | Range      | Default | What it does  |
| ------------ | ---------- | ------- | ------------- |
| **Rate**     | 0 to 20 Hz | 0 Hz    | LFO rate      |
| **→ Pitch**  | −1 to 1    | 0       | Pitch amount  |
| **→ Filter** | −1 to 1    | 0       | Filter amount |

## Modulation

Heading **Mod constellation**, eyebrow **Routes**. Tab **Modulation**.

| Control      | Range        | Default | What it does                   |
| ------------ | ------------ | ------- | ------------------------------ |
| **→ Filter** | −1 to 1      | 0       | Built-in MSEG amount to filter |
| **Rate**     | 0.5 to 20 Hz | 4.0 Hz  | Step sequencer rate            |
| **→ Pitch**  | −1 to 1      | 0       | Sequencer amount to pitch      |

There is no editor on this panel to draw MSEG breakpoints or sequencer steps. The amounts still
move filter and pitch from the built-in shapes.

**Glide** **Time** 0 to 2 s. Init **Off** (0).

## Effects

Heading **Effects bus**, eyebrow **Space**. Tab **Effects**. Sub-tabs: **Dist**, **Comp**,
**Reverb**, **Delay**, **Chorus/Phaser**, **EQ**, **Master**.

**Dist** Mix 0–1 (Init 0), Drive 0–10 (Init 0), Tone 0–1 (Init 0.5).

**Comp** Mix 0–1 (Init 0), Thresh −60 to 0 (Init −20), Ratio 1 to 20 (Init 4), Attack 0.1 to 100
(Init 10), Release 10 to 1000 (Init 100).

**Reverb** Mix 0–1 (Init 0.2), Decay 0–0.99 (Init 0.5), **Plate** / **FDN**. Init **Plate**.

**Delay** Mix 0–1 (Init 0), Time 10 to 2000 (Init 375), Feedback 0–0.95 (Init 0.35).

**Chorus** Mix 0–1 (Init 0), Rate 0.1 to 5 (Init 1.2), Depth 0–1 (Init 0.4). **Phaser** Mix 0–1
(Init 0), Rate 0.1 to 5 (Init 0.5), Depth 0–1 (Init 0.5).

**EQ** is a curve. Drag it. Init is flat: low 100 Hz, mid 1 kHz, high 8 kHz, 0 dB.

**Master** **Width** 0 to 2 (Init 1, readout 100%; below 0.01 reads **Mono**). **Master** 0 to 2
(Init 1, readout 100%).

<!-- ac: SPEC-fermenter-effects/AC-007 -->

## Macro rig

Heading **Performance**, title **Macro rig**, LED **8 macros**. Pad **Bright** / **Motion** (macros
**Brightness** and **Motion**). Knobs: **Brightness**, **Motion**, **Width**, **Dirt**, **Space**,
**Punch**, **Texture**, **Character**. Each 0 to 1, Init 0.5.

Until you move a macro, the oscillator, filter, and effects knobs keep their Init values. Moving a
macro writes its assigned knobs. On **Init**:

- **Brightness** → cutoff
- **Motion** → LFO **→ Filter**
- **Width** → **Width**
- **Dirt** → Dist **Drive** and **Mix**
- **Space** → Reverb **Mix**
- **Punch** → Comp **Mix** and **Thresh**
- **Texture** → Warp **Amount**
- **Character** → a chaos amount that has no dedicated knob

**Matrix** **Assign macro targets** edits those assignments: pick the macro, a target from the
menu, **Center**, **Depth**, **Min**, **Max**, then **Clear**.

## Layers

Tab **Layers**. Heading **Layers**. Plus/minus set 1 to 4 layers (Init 1). Click **Layer 1** …
**Layer 4** to choose which layer the knobs write. The selected row shows
`Patch engine: <engine>`; other rows show **—**.

| Control   | Range   | Default | What it does   |
| --------- | ------- | ------- | -------------- |
| **Level** | 0 to 1  | 1       | Selected layer |
| **Pan**   | −1 to 1 | 0       | Selected layer |

There is no mute, solo, or bounce on this stack.

## Signal Flow

Tab **Signal Flow**. Shows what plays, in the order the engine runs it: one line for each layer,
with the selected layer's oscillator, warp, filter and voice drive, then the shared effects from
**Distortion** to **Output**. Click a stage to open where it is set; an effect opens **Effects** with
that effect selected.

## Scene Morph

Tab **Scene Morph**. **Four corners** blends four factory corners. The puck stays with this session;
the blend writes the patch and names it **Transform**.

## Spectrum

Tab **Spectrum**. Shows a live **Spectrum** analyzer readout for the device output.

## Presets

The knobs in the tables, including **Layers** **Level** / **Pan** and the layer count, save with the
project, per Fermenter. Moving a macro writes those knobs, so the sound you dialled in still comes
back.

**Brightness** through **Character**, **Matrix** assignments, and the current patch name stay with
this session. They are included when you save into **My Patches**.

The active tab, **AMP** / **FILTER**, **Preset bench** search, category, and tag, and the **Scene
Morph** puck stay with this session.

User patches save from the **Current patch** header into **My Patches**.

## Automation and control

The knobs in the tables on this page appear as automation lanes (engine and waveform included).
Tabs, search, and the morph puck do not.

Many knobs accept MIDI learn.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
