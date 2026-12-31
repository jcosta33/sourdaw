# Crumbs — Sample

Crumbs is a MIDI sampler. Drop a file on the panel, pick a mode, and play the track.

**Type** Instrument · **Category** Sample · **Load from** Sidebar → Instruments → Crumbs

The Instruments card reads **Quick · Drum · Slice · Warp — drag & drop any audio**.

The window's title row reads **Crumbs** and holds the loaded file's name, or **No sample**, and
the mode tabs **Quick**, **Drum**, **Slice**, **Warp**, and **Record**. The panel is labelled
**Crumbs controls**. Under the title row, the knobs stand in four groups: **Pitch and stack**,
**Envelope**, **Filter**, and **Output**. Below them are the key row, with the sample's facts at its
right end, and the screen. In **Drum** the pads stand to the right of the screen, or under it in a
narrow panel.

Each Crumbs on a track keeps its own sample, mode, and knobs. A second Crumbs is not a second view
of the first.

## At a glance

- Drop an audio file on the panel. Before that, the name box reads **No sample** and the screen
  reads **Drop a sample to begin**. While you drag, the overlay reads **Drop sample here**.
- Modes: **Quick**, **Drum**, **Slice**, **Warp**, **Record**. A fresh Crumbs is **Quick**.
- Play MIDI on the track. **Quick** maps the sample chromatically. The top right of the screen
  shows **Ready**, **Loading...**, or **Engine unavailable**, and the voice count while voices are
  counted. If the only word would be **Ready** and the screen reads **The waveform can't be
  shown**, no word shows there.

<!-- ac: SPEC-slicer/AC-001, SPEC-unified-sampler-suite/AC-005 -->

## First moves

1. Add Crumbs from the Instruments sidebar.
2. Drop a WAV (or another audio file) onto the panel.
3. Play a MIDI note on that track.
4. Drag **Cutoff** or **Gain**.

Drop is a desktop path. The panel has no other load control.

## Key row

The keys stand on the left of the row above the screen:

| Key                    | When it shows                  |
| ---------------------- | ------------------------------ |
| **Detect slices**      | In **Slice**. Needs a sample.  |
| **Arm**, **Stop**      | In **Record**.                 |
| **Detect loop points** | In every mode. Needs a sample. |

## Sample

The file's name is in the window's title row; a long name is cut short there, and its tooltip holds
the whole name.

The facts stand at the right end of the key row. Each reads **—** until a sample is loaded.

| Fact       | What it shows                                 |
| ---------- | --------------------------------------------- |
| **Length** | Length in seconds                             |
| **Rate**   | Sample rate in kHz                            |
| **Root**   | Detected pitch, or **—**. MIDI 60 is **C4**.  |
| **Tempo**  | Estimated tempo in BPM, or **—**.             |
| **Type**   | **Percussive**, **Tonal**, **Loop**, or **—** |

<!-- ac: SPEC-unified-sampler-suite/AC-006, SPEC-unified-sampler-suite/AC-038 -->

A drop also picks a mode: **percussive** → **Drum**, **loop** → **Slice**, otherwise **Quick**.

The loaded file path and the mode save with the project. Reload needs that path still on disk.

## Screen

The loaded sample is drawn across the screen. A stereo file is drawn from both channels. In
**Slice**, markers sit on top of it. If no waveform could be read for the sample, the screen reads
**The waveform can't be shown** instead.

## Mode

**Quick**, **Drum**, **Slice**, **Warp**, **Record**, as tabs in the title row. Init **Quick**. The
mode saves with the project.

**Warp** has no extra knobs on this panel. It still switches the engine into warp playback.

## Knobs

### Pitch and stack

<!-- ac: SPEC-unified-sampler-suite/AC-026 -->

| Control    | Range         | Default | Readout       |
| ---------- | ------------- | ------- | ------------- |
| **Tune**   | −24 to +24 st | 0       | semitones     |
| **Voices** | 1 to 8        | 1       | stacked count |
| **Detune** | 0 to 100 ct   | 0       | cents         |
| **Spread** | 0 to 1        | 0       | percent       |

While **Voices** is 1, **Detune** and **Spread** are faded. They can still be set.

### Envelope

| Control     | Range         | Default | Readout                                 |
| ----------- | ------------- | ------- | --------------------------------------- |
| **Attack**  | 0.001 to 2 s  | 0.001 s | milliseconds below 0.1 s, else seconds  |
| **Hold**    | 0 to 2 s      | 0 s     | milliseconds below 0.1 s, else seconds  |
| **Decay**   | 0.001 to 5 s  | 0.3 s   | milliseconds below 0.1 s, else seconds  |
| **Sustain** | 0 to 1        | 1       | percent                                 |
| **Release** | 0.001 to 10 s | 0.1 s   | milliseconds below 0.1 s, else seconds  |

In **Slice** mode **Release** is faded: it has no effect on slices.

### Filter and Output

| Control       | Range           | Default  | Readout               |
| ------------- | --------------- | -------- | --------------------- |
| **Cutoff**    | 20 Hz to 20 kHz | 20.0 kHz | Hz, or kHz from 1 kHz |
| **Resonance** | 0.5 to 20       | 1.0      | the value             |
| **Gain**      | 0 to 2          | 0.8      | percent               |
| **Pan**       | −1 to +1        | 0        | **C**, **L**n, **R**n |

**Attack**, **Decay**, **Release**, and **Cutoff** turn on a logarithmic scale.

These knobs save with the project and appear as automation lanes.

## Pads

Visible in **Drum**, to the right of the screen, or under it in a narrow panel. Sixteen pads,
**Pad 1** … **Pad 16**. Pad 1 is MIDI **C2**; each next pad is one semitone up. Drag a pad onto
another to reorder. Reorder stays with this session. Clicking a pad selects and auditions it. It
does not record a MIDI note into the arrangement.

## Slices

Visible in **Slice**. **Detect slices** draws markers on the screen, and the top left of the screen
says how many there are. Drag a marker to move it, or move the focused marker with the left and
right arrow keys. Labels are **S1**, **S2**, … Markers stay with this session.

> [!WARNING]
> **Not yet active.** The markers are a picture. They do not change which region a MIDI note plays:
> the keys play 16 equal slices.

## Loop points

**Detect loop points** sets the loop region used by Quick playback. The detected loop stays with
this session and does not save with the project.

<!-- ac: SPEC-unified-sampler-suite/AC-020 -->

## Recorder

Visible in **Record**, as **Arm** and **Stop** in the key row. The top right of the screen follows
the take: **Ready**, **Preparing...**, **Waiting...**, **Recording...**, **Finishing...**,
**Completed**, **Cancelled**, or **Failed**. A failure's reason shows at the top left.

<!-- ac: SPEC-unified-sampler-suite/AC-019 -->

> [!NOTE]
> **Alpha.** Arm and Stop talk to the desktop recorder. The take does not appear as a named file in
> the title row or in the sample's facts. Drop remains the way to load audio.

## Presets

Mode, the dropped file reference, and the knobs in the tables save with the project, per Crumbs.

Pad order, slice markers, detected loop points, the recorder's state, and the drop overlay stay
with this session.

## Automation and control

**Gain**, **Attack**, **Hold**, **Decay**, **Sustain**, **Release**, **Filter Cutoff**, **Filter
Resonance**, **Tune**, **Pan**, **Voices**, **Detune Spread**, and **Stereo Spread** appear as
automation lanes.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
