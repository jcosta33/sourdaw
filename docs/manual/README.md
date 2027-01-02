# Sourdaw User Manual

How to use Sourdaw. This manual describes what the application does and how to operate it. It does
not describe how it is built.

The manual is incomplete: not every panel, device, or shortcut is documented yet. Known gaps are
labeled where they occur.

> **Note**: For architecture and contribution documentation, see [the developer docs](../README.md).
> Different audience, different book.

## Start here

- [Concepts](./02-concepts.md) — the ideas the rest of the manual assumes

## Device reference

Organized by what a device does, not by its name.

**EQ & Filter** — [EQ](./devices/20-eq.md) (three-band equalizer)

**Dynamics** — [Gluten](./devices/07-gluten.md) (compressor), [Crust](./devices/08-crust.md) (limiter)

**Mastering** — [Proof](./devices/10-proof.md) (mastering chain)

**Time & Space** — [Dutch Oven](./devices/09-dutch-oven.md) (reverb)

**Amp and distortion** — [Grinder](./devices/11-grinder.md) (guitar amp and cabinet)

**Tuning** — [Scoring](./devices/12-scoring.md) (tuner)

**Creative multi-FX** — [Bacteria](./devices/13-bacteria.md) (multi-band mangler)

**MIDI FX** — [Yeast](./devices/14-yeast.md) (MIDI rack)

**Orchestra** — [Levain](./devices/15-levain.md) (sampled orchestra)

**Drums** — [Toaster](./devices/16-toaster.md) (drum pads and sequencer)

**Synth** — [Fermenter](./devices/17-fermenter.md) (wavetable and analog synth)

**Sample** — [Crumbs](./devices/18-crumbs.md) (drag-and-drop sampler)

**Pitch** — [Knead](./devices/19-knead.md) (clip pitch correction)

**Piano** — [Grand Boule](./devices/21-grand-boule.md) (physical-modeling piano)

**Not yet documented:** built-in devices such as Transient Shaper (dynamics effect) have no pages yet.

## Conventions used in this manual

Sourdaw is in active development. Where a feature is incomplete, this manual says so at the point
you would otherwise be confused, using one of three markers.

> [!NOTE]
> **Alpha.** The feature works and does what this page describes, but it is incomplete and will
> change.

> [!WARNING]
> **Not yet active.** The control is on screen and remembers its value, but has no effect yet. The
> marker states exactly which cases are affected.

> [!WARNING]
> **Limited coverage.** The feature works, but only for the cases the marker names. The rest is
> incomplete or behaves differently; the marker states exactly which cases are affected.

Anything with no marker works as written. Features with no usable entry point are left out entirely
rather than promised — this is a manual, not a roadmap.

## Reading a device page

Every device page follows the same shape, so you can skip to what you need:

- **At a glance** and **First moves** get you a result in under a minute.
- One section per panel section, in the order the panel presents them, each a table of
  **Control · Range · Default · What it does**.
- Notes under a table cover only controls where the label and range do not tell the whole story.
- **Meters and readouts**, **Presets**, and **Automation and control** close the page.

Ranges and defaults are the real ones. Where a control behaves differently depending on another
control, the table says which.

## Names

This manual uses the names printed on screen.

The devices are named after baking. The interface does not explain why, and neither does this
manual, so every device page states its category next to its name and the reference above is
grouped by what things do rather than what they are called. You will not have to know that Gluten
is a compressor to find a compressor.

Internal names occasionally surface where the interface has no say — inside a saved project file,
for instance. When the manual gains a glossary, those go there.
