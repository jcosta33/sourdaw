# Fermenter — Synth

Fermenter is a MIDI instrument: wavetable and analog-style oscillators, a filter, envelopes, and
an effects bus on one panel.

**Type** Instrument · **Category** Synth · **Load from** Sidebar → Instruments → Fermenter

The Instruments card reads **Wavetable + VA oscillators · TPT filter · Mod matrix**.

On a wide window the panel has two columns: the tabs on the left and the **Macro rig** on the right.
The **Presets** button opens the preset list in place of the tab; while the list is open, the **Editor**
key in the tab row returns to the selected tab.

Each Fermenter on a track keeps its own patch and knobs. A second Fermenter is not a second view of
the first.

## At a glance

- Play MIDI on the track. A fresh Fermenter is patch **Init**, engine **Wavetable**, wave **Saw**.
- Nine tabs: **Oscillator**, **Filter**, **Envelopes**, **Modulation**, **Effects**, **Layers**,
  **Signal Flow**, **Scene Morph**, and **Spectrum**. They do not change the patch by themselves.
- **Macro rig** is eight macros plus the **Motion and Bright** pad. Moving a macro also writes the
  knobs it is assigned to.
- Many controls dim while they have no effect on the sound, and say why. You can still set them.
- Double-click a knob to return it to its default.

<!-- ac: SPEC-fermenter-ui/AC-001 -->

## First moves

1. Add Fermenter from the Instruments sidebar. It opens on **Oscillator**, patch **Init**.
2. Play a MIDI note on that track.
3. Open **Filter** and drag **Cutoff**.
4. Drag the pad in the **Macro rig** if you want a larger move.

## Presets

The **Presets** button shows the list. **Close presets**, Escape, choosing a tab, or **Editor** in the
tab row closes it; **Editor** appears only while the list is open and also returns focus to the selected
tab.

**Search presets** filters by name or tag. Category keys are **All**, **My Patches**, **Synth**,
**Bass**, **Lead**, **Pad**, **Keys**, **Strings**, **Drums**, and **FX**. Tag keys narrow a category
further (there are none on **My Patches**). The list shows how many presets match (`N presets`).
Under **All**, and while you search, it groups them by category, except under **My Patches**. The
loaded preset is marked.

<!-- ac: SPEC-fermenter-presets/AC-003 -->

## Title row and tab row

The window's title row shows the patch name (**Init** on a new device), with **Previous preset** and
**Next preset**. These step through the presets that match the list's search and filters, whether the
list is open or not. **Modified** appears when the patch differs from the one you started from. In a
narrower window it shows as a star before the name.

The same row has **Presets**, save, **Reset patch to default** (back to **Init**), and **Randomize
patch** (a new patch named **Random**).

**A** / **B** compare once you have loaded a preset: **A** is the patch you had before, **B** is the
preset.

The right end of the tab row shows the active voice count (`N voices`) and the stereo output meter.
In a narrow window they move under the tabs.

<!-- ac: SPEC-fermenter-ui/AC-002 -->

## Oscillator

Tab **Oscillator** (default).

**Layer** keys **1**–**4** choose which layer you are editing; a layer that is not in use says so.
When more than one layer is in use, or the chosen one is not, the panel notes **Patch settings may
differ from individual layers**.

Engine keys: **Wavetable**, **Analog**, **FM**, **String**, **Granular**, **Additive**, **Sampler**.

The picture shows the oscillator's shape for **Wavetable**, **Analog**, **FM**, and **Additive**,
including warp. It is drawn for 48 kHz. **String**, **Granular**, and **Sampler** show the
instrument's recent output instead, which can leave out live notes (see [Spectrum](#spectrum)).

Wave keys over the picture: **Sine**, **Saw**, **Square**, **Triangle**. Only **Wavetable** and
**Analog** use the wave shape. Init is **Saw**.

<!-- ac: SPEC-fermenter-virtual-analog/AC-003 -->

**Source** and **Noise**:

| Control         | Range           | Default | What it does                                                    |
| --------------- | --------------- | ------- | --------------------------------------------------------------- |
| **Level**       | 0 to 100%       | 80%     | Oscillator level                                                |
| **Coarse**      | −24 to +24 st   | 0       | Semitones                                                       |
| **Fine**        | −100 to +100 ct | 0       | Cents                                                           |
| **Width**       | 5 to 95%        | 50%     | Pulse width. Only the **Analog** square with one voice uses it. |
| Noise **Level** | 0 to 100%       | 0%      | Noise mix. **White**, **Pink**, **Brown**.                      |

<!-- ac: SPEC-fermenter-virtual-analog/AC-002 -->

**Wavetable** and **Analog** show the **Unison** group. **FM**, **String**, **Granular**,
**Additive**, and **Sampler** replace it with the engine's own controls.

<!-- ac: SPEC-fermenter-wavetable/AC-006 -->

### Unison (Wavetable, Analog)

| Control    | Range       | Default | What it does  |
| ---------- | ----------- | ------- | ------------- |
| **Voices** | 1 to 16     | 1       | Unison voices |
| **Detune** | 0 to 100 ct | 15 ct   | Cents         |
| **Spread** | 0 to 100%   | 70%     | Stereo spread |

### FM

**Modulation** holds the **FM algorithm** menu (Init **Stack (4→3→2→1)**), **Feedback** (0 to 100%,
Init 0%), and **Depth** (0 to 4, Init 1). Operators 1–4 each have **Ratio** (0.5× to 16×, Init
1 / 2 / 3 / 4) and **Level** (0 to 100%, Init 100 / 80 / 50 / 30%). **Depth** does nothing when no
operator modulates another (**Additive (all)**).

### String

| Control        | Range      | Default | What it does                      |
| -------------- | ---------- | ------- | --------------------------------- |
| **Damping**    | 0 to 99%   | 50%     | Higher is a darker, shorter pluck |
| **Brightness** | 10 to 100% | 70%     | Brightness of the string          |

<!-- ac: SPEC-fermenter-physical-modeling/AC-004 -->

### Grains

| Control      | Range            | Default | What it does      |
| ------------ | ---------------- | ------- | ----------------- |
| **Density**  | 1 to 100 /s      | 20 /s   | Grains per second |
| **Size**     | 5 to 500 ms      | 50 ms   | Grain length      |
| **Position** | 0 to 100%        | 0%      | Read position     |
| **Spray**    | 0 to 100%        | 10%     | Position scatter  |
| **Pitch**    | ±0.0 to ±12.0 st | ±0.0 st | Pitch variation   |
| **Spread**   | 0 to 100%        | 50%     | Grain pan spread  |

### Partials

| Control      | Range       | Default | What it does                              |
| ------------ | ----------- | ------- | ----------------------------------------- |
| **Partials** | 1 to 64     | 32      | Number of partials                        |
| **Tilt**     | −6 to +6 dB | 0 dB    | Spectrum tilt. Needs at least 3 partials. |
| **Odd**      | 0 to 100%   | 0%      | Odd-harmonic emphasis. Needs at least 2.  |
| **Inharm**   | 0 to 10%    | 0%      | Inharmonicity                             |

<!-- ac: SPEC-fermenter-additive/AC-001, SPEC-fermenter-additive/AC-003, SPEC-fermenter-additive/AC-004 -->

### Sample

Modes **One-shot**, **Loop**, **Ping-pong**. **Start** / **End** 0 to 100%, Init 0% / 100%.

> [!NOTE]
> **Alpha.** Sampler plays an internal default wave. There is no control on this panel to load your
> own audio.

### Warp and audio-rate modulation

**Warp** modes: **Off**, **Sync**, **Quantize**, **Squeeze**, **Bend**, **Formant**, **Fold**. Init
**Off**. **Amount** (0 to 100%, Init 0%).

**Audio-rate modulation** targets: **Off**, **Pitch** (FM), **Amp** (AM), **Filter**. **Rate** (0 to
5000 Hz) and **Depth** (0 to 100%). It needs a target, a rate above 0 Hz, and depth above 0%.

## Filter

Tab **Filter**. Models: **SVF** (clean), **Moog** (warm), **Diode** (acid), **Formant** (vowel),
**MS-20** (grit), **SEM** (cream). Init **SVF**.

**Type** keys work for two models. **SVF** has **Low** pass, **High** pass, **Band** pass, and
**Notch**. **SEM** runs from **Low** through **Low notch** and **High notch** to **High**. Init
**Low**.

| Control       | Range           | Default | What it does           |
| ------------- | --------------- | ------- | ---------------------- |
| **Cutoff**    | 20 Hz to 20 kHz | 5.0 kHz | Cutoff                 |
| **Resonance** | 0.5 to 20       | 1.0     | Resonance              |
| **Drive**     | 0 to 10         | 0       | Filter drive           |
| **Envelope**  | −100 to +100%   | +50%    | Filter envelope amount |
| **Key track** | 0 to 100%       | 0%      | Key tracking           |

**Cutoff**, **Resonance**, and **Drive** sit under **Filter**; **Envelope** and **Key track** under
**Movement**.

The picture shows the model's response to a quiet signal, drawn for 48 kHz. It leaves out drive,
envelope, LFO, and key tracking. A filter pushed into ringing by itself reads **Self-oscillating**.
**Diode** draws no curve with **Cutoff** above 12 kHz. Drag the picture to set **Cutoff** and
**Resonance**.

## Envelopes

Tab **Envelopes**. **Amp** and **Filter** choose which envelope the picture's handles edit; all eight
knobs always work. Both envelopes belong to the patch. The picture draws both.

| Control     | Range        | Init Amp | Init Filter |
| ----------- | ------------ | -------- | ----------- |
| **Attack**  | 1 ms to 5 s  | 10 ms    | 10 ms       |
| **Decay**   | 1 ms to 5 s  | 200 ms   | 300 ms      |
| **Sustain** | 0 to 100%    | 70%      | 0%          |
| **Release** | 1 ms to 10 s | 300 ms   | 300 ms      |

Drag the handles on the picture to set the chosen envelope. The handle between decay and sustain
also moves up and down to set **Sustain**.

### LFO

Shapes **Sine**, **Triangle**, **Saw**, **Square**. Init **Sine**. The picture shows one second of
the wave.

| Control    | Range         | Default | What it does  |
| ---------- | ------------- | ------- | ------------- |
| **Rate**   | 0 to 20 Hz    | 0 Hz    | LFO rate      |
| **Pitch**  | −100 to +100% | 0%      | Pitch amount  |
| **Filter** | −100 to +100% | 0%      | Filter amount |

## Modulation

Tab **Modulation**.

| Group       | Control    | Range         | Default | What it does                      |
| ----------- | ---------- | ------------- | ------- | --------------------------------- |
| **Contour** | **Filter** | −100 to +100% | 0%      | Built-in contour amount to filter |
| **Steps**   | **Rate**   | 0.5 to 20 Hz  | 4.0 Hz  | Step sequencer rate               |
| **Steps**   | **Pitch**  | −100 to +100% | 0%      | Sequencer amount to pitch         |
| **Chaos**   | **Amount** | 0 to 100%     | 0%      | Chaos amount                      |
| **Chaos**   | **Speed**  | 0.01× to 10×  | 1×      | Chaos speed                       |
| **Chaos**   | **Drift**  | 0 to 100%     | 0%      | Oscillator drift                  |
| **Glide**   | **Time**   | Off to 2 s    | Off     | Glide between notes               |

**Glide** also chooses **Always** or **Legato**.

The **Contour** and **Steps** pictures show the built-in shapes: a rise in 10 ms, a fall to 70% in
200 ms, a hold while the key is down and a 300 ms release; and eight steps alternating up and down.
There is no editor on this panel to draw either. The amounts move filter and pitch from those shapes.

## Effects

Tab **Effects**. Nine keys in a row, each showing whether its effect is at work: **Voice**,
**Distortion**, **Compressor**, **Reverb**, **Delay**, **Chorus**, **Phaser**, **EQ**, **Output**.
**Voice** is drive on each voice; the rest act on the layers added together, in that order.

**Voice** **Drive** 0 to 10 (Init 0).

**Distortion** Drive 0–10 (Init 0), Tone 0–100% (Init 50%), Mix 0–100% (Init 0%).

**Compressor** Threshold −60 to 0 dB (Init −20), Ratio 1:1 to 20:1 (Init 4:1), Attack 0.1 to 100 ms
(Init 10), Release 10 to 1000 ms (Init 100), Mix 0–100% (Init 0%).

**Reverb** Decay 0–99% (Init 50%), Mix 0–100% (Init 20%), **Plate** / **FDN**. Init **Plate**.

**Delay** Time 10 to 2000 ms (Init 375), Feedback 0–95% (Init 35%), Mix 0–100% (Init 0%).

**Chorus** Rate 0.1 to 5 Hz (Init 1.2), Depth 0–100% (Init 40%), Mix 0–100% (Init 0%). **Phaser**
Rate 0.1 to 5 Hz (Init 0.5), Depth 0–100% (Init 50%), Mix 0–100% (Init 0%).

**EQ** has three bands, **Low**, **Mid**, and **High**, each with **Frequency**, **Gain** (−24 to
+24 dB), and **Q** (0.1 to 10). Init is flat: 100 Hz (20 to 500), 1 kHz (200 Hz to 8 kHz), and 8 kHz
(2 to 20 kHz), 0 dB.

**Output** **Width** 0 to 200% (Init 100%; 0 reads **Mono**). **Master** 0 to 200% (Init 100%).

The pictures are drawn for 48 kHz. You can drag the **Distortion**, **Compressor**, **Delay**, and
**EQ** pictures; each value also has a knob.

<!-- ac: SPEC-fermenter-effects/AC-007 -->

## Layers

Tab **Layers**. Four rows; **Add layer** and **Remove layer** set 1 to 4 layers (Init 1). Choose a
**Layer** row to pick which layer the knobs write. The chosen row also names its engine, and the
picture shows that layer. When more than one layer is in use, or the chosen one is not, the tab notes
**Patch settings may differ from individual layers**.

| Control   | Range            | Default | What it does |
| --------- | ---------------- | ------- | ------------ |
| **Level** | 0 to 100%        | 100%    | Chosen layer |
| **Pan**   | L 100% to R 100% | C       | Chosen layer |

There is no mute, solo, or bounce on this stack.

## Signal Flow

Tab **Signal Flow**. Shows what plays, in the order the engine runs it: one line for each layer, with
the chosen layer's oscillator, warp, filter and voice drive, then the shared effects from
**Distortion** to **Output**. The other layers show their names only. The filter stage names its type
where the model has one, and says **self-oscillating** instead of the resonance when it rings by
itself. Choose a stage to open where it is set; an effect opens **Effects** with that effect
selected.

## Scene Morph

Tab **Scene Morph**. A pad between four factory sounds: **Blank Dough** (top left), **Superloaf**
(top right), **Rye Darkness** (bottom left), and **Acid Leaven** (bottom right). Moving the dot blends
them, writes the patch, and names it **Transform**. The corners show each sound's share.

**Not applied** means the dot's place is not in the sound: before you first move it, or after you
change the patch another way. The patch changes as you drag, and releasing keeps it, without an undo
step. Escape puts back what you had. If tracks are moved meanwhile, the drag can end, and what had
reached the project stays.

## Spectrum

Tab **Spectrum**. Two pictures of this instrument's own output, taken before the track's effects,
with left and right mixed:

- The spectrum, 20 Hz to 20 kHz, with level marks at 0, −30, and −60 dB.
- The waveform, the last 20 ms, held still on a repeating note.

In the desktop app, while the song plays and native playback carries this track, notes you play live
do not show in these pictures, the voice count, or the output meter; notes from clips do.

## Macro rig

Eight macros: **Brightness**, **Motion**, **Width**, **Dirt**, **Space**, **Punch**, **Texture**,
**Character**. Each 0 to 100%, Init 50%. On the **Motion and Bright** pad, left to right is
**Brightness** and bottom to top is **Motion**. You hear a drag while you make it, and each pointer
sample writes the pair to the project, without an undo step. Releasing adds no further write. What has
been written stays if tracks are moved meanwhile, and the drag can end.

Until you move a macro, the knobs keep their Init values. Moving a macro writes its targets. On
**Init**:

- **Brightness** → filter **Cutoff**
- **Motion** → LFO **Filter**
- **Width** → output **Width**
- **Dirt** → Distortion **Drive** and **Mix**
- **Space** → Reverb **Mix**
- **Punch** → Compressor **Mix** and **Threshold**
- **Texture** → Warp **Amount**
- **Character** → Chaos **Amount**

Choose a macro's name to see its targets. Add a target (up to three) or remove one. Each target has a
curve (**Linear** or **Exponential**) and **Center**, **Depth**, **Min**, and **Max**, typed in the
parameter's unit. A knob that the chosen macro moves shows how far it reaches.

## What is saved

The patch saves with the project, per Fermenter: knobs and choices (including the layer count, and
**Level** / **Pan** of the chosen layer), macro positions and targets, and the patch name.

The open tab, **Amp** / **Filter**, the preset search, category, and tag, and the **Scene Morph** dot
are not saved with the project.

To keep a sound for other projects, save it from the title row: give it a name and press Enter. It
appears under **My Patches**.

## Automation and control

The knobs in the tables on this page appear as automation lanes (engine and waveform included).
Tabs, search, and the morph pad do not.

Many knobs accept MIDI learn.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
