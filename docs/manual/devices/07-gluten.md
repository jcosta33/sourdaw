# Gluten — Compressor

Gluten is a compressor with four selectable topologies, each with its own timing behaviour and
colour. Reach for it for bus glue, for level control on individual tracks, and for the deliberate
pumping and harmonic character that hardware-modelled compressors produce. When one stage is not
enough, a second topology can be blended in behind the first.

Picking the topology is most of the work. The rest of this page is what each one listens to.

**Type** Audio effect · **Category** Dynamics · **Load from** Sidebar → Effects → Gluten

## At a glance

- Four topologies — VCA, Opto, FET, Diode — with different timing and colour.
- Four style keys — Glue, Punch, Smooth, Pump — that reset topology and timing in one click.
- 16 presets across bus, vocal, drums, mastering, and creative categories.
- A draggable transfer curve, a gain-reduction meter, and rolling history.
- Parallel mix, lookahead, and delta monitoring built in.

## First moves

1. Add Gluten to a track or bus and play material through it.
2. Pick a topology. VCA for bus glue, Opto for vocals, FET for drums, Diode for weight.
3. Lower **Threshold** until **Grab** reads 3–6 dB on the loudest passages.
4. Set **Ratio** — 2:1 to 4:1 for glue, 8:1 and above for control.
5. Raise **Makeup** until bypassed and active levels match, or turn on **Auto gain**.

The presets, **Delta**, and **Match** sit in the title row, beside five tabs: **Dynamics**,
**Detector**, **Sidechain**, **Routing**, and **Advanced**. The curve, the gain-reduction meter, the
topology cards, the style keys, and **Then into** sit above the tab content and are the same
whichever tab is chosen. The timing and level/mix knob row is present in every tab. At the minimum
window size, scrolling to a tab can move the shared content above it out of view; while a second
stage runs, **Then into** and its amount stay pinned at the top of the workspace.

## Topology

Topology is the first choice, not a flavour applied afterwards. Each one responds to a different
subset of the controls. The ones it does not read stay in place and go grey, and hovering one tells
you which topology cannot hear it and why — so the layout never shifts under you when you switch,
and a knob that does nothing is never mistaken for a knob that is broken. Greying refuses your hand
only: automation lanes, saved values, and anything already drawn are untouched.

| Topology  | Character                           | Shaped by                                                                                              |
| --------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------ |
| **VCA**   | Clean, disciplined, predictable     | Threshold, Ratio, Knee, Attack, Release, Auto release, Range, Color, VCA type, Feedback / Feed forward |
| **Opto**  | Slow, self-levelling, forgiving     | Threshold, Compress / Limit                                                                            |
| **FET**   | Fast, aggressive, harmonically rich | Threshold, Ratio, Attack, Release, Oversampling, Input, Output, Xfmr, Odd, Even, All buttons           |
| **Diode** | Dense and weighty                   | Threshold, Ratio, Attack, Recovery, Oversampling, and the sidechain filters                            |

Every topology ignores something, and the table above only lists what each one _reads_. Stated the
other way round, because a greyed control needs a page to look it up on:

| Topology  | Ignores                                                         |
| --------- | --------------------------------------------------------------- |
| **VCA**   | Oversampling                                                    |
| **Opto**  | Ratio, Attack, Release, Auto release, Knee, Range, Oversampling |
| **FET**   | Knee, Range, Auto release                                       |
| **Diode** | Release, Auto release, Knee, Range                              |

Opto is the widest gap: its timing comes from the modelled cell, and Threshold is the only shaping
control you have. If you want to dial timing by hand, pick another topology. **Knee** and **Range**
are fixed constants inside the FET and Diode stages rather than absent ideas — the compressors use a
knee and a reduction ceiling, you just cannot set them. **Auto release** exists only on the VCA.
**Oversampling** works on a nonlinear stage, and only the FET and the Diode have one that uses it.

Detector filtering, external sidechain, detection mode, and stereo link act on every topology —
including the default VCA — see the Detector section.

A second stage reopens any of them. A control the first topology cannot hear goes live again the
moment **Then into** names a topology that can — Release on Diode into VCA is a real control, and the
panel treats it as one.

Two knobs have a narrower travel on some topologies. **Attack** spans 0.02–250 ms, but 0.02–2 ms on
FET and 0.5–30 ms on Diode. **Ratio** spans 1.5:1 to 6:1 on Diode. Both are deliberate: the modelled
hardware had no more range than that.

## Style

The four style keys — Glue, Punch, Smooth, Pump — are one-click starting points, not modifiers. Each
one rewrites Topology, Threshold, Ratio, Attack, Release, and several other controls at once. Use one
as a departure point, then adjust.

## Curve and timing

The curve, **Threshold**, **Ratio**, and **Knee** sit above the tab content whichever tab is
chosen. **Attack**, **Release**, **Amount**, and **Range** are in the knob row present in every tab.

| Control       | Range          | Default | What it does                                                                                       |
| ------------- | -------------- | ------- | -------------------------------------------------------------------------------------------------- |
| **Threshold** | −60 to 0 dB    | −18 dB  | Level above which gain reduction begins. Draggable directly on the curve.                          |
| **Ratio**     | 1:1 to 20:1    | 4:1     | How hard signal above the threshold is reduced. Diode reads only 1.5:1 to 6:1.                     |
| **Knee**      | 0 to 30 dB     | 6 dB    | Width of the soft transition around the threshold. VCA only.                                       |
| **Attack**    | 0.02 to 250 ms | 10 ms   | How quickly reduction engages. Ignored by Opto; FET reads only 0.02–2 ms and Diode only 0.5–30 ms. |
| **Release**   | 25 to 5000 ms  | 300 ms  | How quickly reduction recovers. VCA and FET only.                                                  |
| **Amount**    | 0 to 100%      | 50%     | Macro that sets Threshold and Ratio together.                                                      |

**Amount** sweeps Threshold and Ratio in one gesture. The Threshold and Ratio controls move with it,
and touching either one afterwards overrides what Amount set. Use one or the other, not both.

## Level and mix

**Makeup**, **Mix**, **Range**, **Auto release**, and **Auto gain** are in the knob row present in
every tab, **Link** is on **Routing**, **Look** is on **Advanced**, and **Delta** and **Match** are
in the title row.

| Control             | Range                 | Default              | What it does                                                             |
| ------------------- | --------------------- | -------------------- | ------------------------------------------------------------------------ |
| **Makeup**          | −12 to +24 dB         | 0 dB                 | Gain applied to the compressed signal before the mix.                    |
| **Mix**             | 0 to 100%             | 100%                 | Blend of compressed and dry signal.                                      |
| **Range**           | 0 to 60 dB            | 15 dB                | Ceiling on total gain reduction. VCA only.                               |
| **Link**            | 0 to 100%             | 100%                 | How much the two channels share one detector reading.                    |
| **Look**            | 0 to 20 ms            | 0 ms                 | Delays the audio so reduction starts before the transient.               |
| **Then into**       | Nothing or a topology | Nothing              | The second compressor. See Then into, below.                             |
| Second stage amount | 1 to 100%             | 100% when brought in | Blends in the second topology. Shown beside **Then into** while it runs. |
| **Auto release**    | On / Off              | On                   | Adapts release to the material. VCA only.                                |
| **Auto gain**       | On / Off              | Off                  | Estimates makeup gain from Threshold and Ratio.                          |
| **Delta**           | On / Off              | Off                  | Monitors only what compression removed.                                  |
| **Match**           | On / Off              | Off                  | Level-matches the bypassed signal to the processed one.                  |

**Mix** blends against the lookahead-delayed dry signal, so parallel settings stay phase-aligned at
any **Look** value. **Match** acts only while the device is bypassed — it is for honest A/B, not for
setting output level. It is the one control that does nothing in the device's ordinary running state
and is still left fully live, because greying it whenever the device is _not_ bypassed would hide it
for almost the whole session.

Anything greyed says what is refused and what to do about it: point at it, move keyboard focus to it
or tap it.

**Link** is on the detector, never on the output. At 100% both channels read the louder of the two
and duck together, so the stereo image stays put — this is what you want on a bus. At 0% each
channel gets its own reading and they breathe independently, which widens the image and can pull it
off centre when one side is much louder. Anything in between blends the two readings. It applies on
all four topologies — but not under **Dual mono**, which _is_ an unlinked detector, so Link goes
grey while that stereo mode is selected.

## Detector

The detector controls shape what the compressor listens to. **RMS · PEAK** and **Thrust** are on the
**Detector** tab; the filters, the bell, and **Ext SC** are on **Sidechain**. The table also lists the
stereo mode, on **Routing**, and **Oversampling**, on **Advanced**.

| Control                             | Range           | Default | What it does                                                                                                                               |
| ----------------------------------- | --------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **SC HPF**                          | 20 Hz to 500 Hz | 80 Hz   | Removes low end from the detector so bass stops driving reduction. Switched by the **HPF** toggle, on by default.                          |
| **SC LPF**                          | 1 kHz to 20 kHz | 20 kHz  | Removes high end from the detector. Switched by the **LPF** toggle, off by default.                                                        |
| **SC EQ**                           | 20 Hz to 20 kHz | 1 kHz   | Centre frequency of a detector bell filter. Switched by the **SC EQ** toggle, off by default.                                              |
| **EQ Gain**                         | −18 to +18 dB   | 0 dB    | Boost or cut at the detector bell. Boost makes that band trigger harder.                                                                   |
| **EQ Q**                            | 0.1 to 10       | 1       | Width of the detector bell.                                                                                                                |
| **Thrust** Off · Med · Loud         | —               | Off     | Tilts the detector toward high frequencies.                                                                                                |
| **Ext SC**                          | On / Off        | Off     | Detects from a routed sidechain source instead of the input.                                                                               |
| **RMS · PEAK**                      | —               | RMS     | What the detector measures. RMS averages over 10 ms and follows loudness; PEAK reacts to the instant.                                      |
| **Stereo · Mid · Side · Dual mono** | —               | Stereo  | Which part of the stereo image is compressed. Dual mono also forces Link to 0.                                                             |
| **Oversampling**                    | 1× · 2× · 4×    | 1×      | Oversamples the nonlinear stages. FET and Diode only — the VCA's stage is not oversampled yet, and Opto has no nonlinearity to oversample. |

The bell is a no-op until **EQ Gain** leaves 0 dB, so **SC EQ** and **EQ Q** go grey until you move
it — set the gain first, then centre and narrow.

> [!NOTE]
> **Detector filtering is live on every topology.** SC HPF, SC LPF, SC EQ, EQ Gain, EQ Q, the HPF,
> LPF and SC EQ toggles, Thrust, **Ext SC**, detection mode (RMS · PEAK), and Link all act on the
> selected topology — including the default VCA. External sidechain reaches that topology's
> detector once **Ext SC** is on. Two limits stay: **Oversampling** is FET and Diode only, and **Dual
> mono** forces Link to 0. SC EQ frequency and Q stay grey while EQ Gain is 0 dB.

RMS is the default and the usual choice for glue: it ignores single transients and follows how loud
the material actually is. Switch to PEAK when you need the compressor to catch the transient itself
— a slapped bass, a snare crack. The two also change how Attack reads, since peak detection reaches
the threshold sooner.

To duck a bass under a kick, route the kick to this track's sidechain input, then turn on **Ext SC**
— on whatever topology is selected.

## Character

These controls are on the **Advanced** tab and change with the topology you selected. It also shows
the second stage's controls, under their own headings — the second stage is a real compressor and
hears its own controls, so a Diode running behind a VCA has its Recovery switch here even though
Diode is not the primary. With **Then into** back at Nothing, the last second stage's controls stay
on the page and go grey instead of vanishing.

**VCA** — **Color** (0 to 0.02, default 0.003) adds nonlinearity to the gain element. **VCA type**
selects 0 (Ideal), 1 (THAT 2181), or 2 (DBX 202), and starts on 1. Changing the type sets **Color**
to 0, 0.003 or 0.008 for those positions; turn Color afterwards to override it. **Feedback / Feed
forward** switches the detector's position: Feedback is softer and more forgiving, Feed forward is
tighter and more accurate.

**Opto** — **Compress / Limit** leans harder on the modelled cell.

**FET** — **Input** (−12 to +24 dB) and **Output** (−24 to +24 dB) drive the stage and compensate
for it. **Xfmr** (0 to 3, default 1.2) sets transformer drive. **Odd** (0 to 0.5, default 0.15) and
**Even** (0 to 0.3, default 0) set harmonic content directly. **All buttons** engages the
ratio-crush mode.

**Diode** — **Recovery 1** to **Recovery 5** (default 3) replaces Release on this topology, and the
Release knob and **Auto release** go grey while Diode is selected to say so. Each position is a fixed
release time: 50 ms, 100 ms, 400 ms, 800 ms, and 1.5 s. Low positions let the level spring back
between hits; high positions hold the reduction through the tail and pump more.

## Then into

**Then into** runs a second topology **in series** behind the first — the second compressor processes
the first one's output. Choosing a topology while no second stage is running — including when the
menu reads Nothing because the primary matches the stored second type — brings it in at 100%, as
one step that one undo takes back. Changing the type of a running second stage keeps its amount. The
amount field beside the menu crossfades between the single-stage and dual-stage result.
**Nothing** sets the amount to 0% and switches the second stage off.

Your primary topology is greyed in the menu, because the two stages have to differ for the second one
to run at all. If you later change the primary to the second stage's topology, the menu reads Nothing
and a line under it says why. A slow topology behind a fast one is the usual pairing: FET for
transients, then VCA or Opto for the sustained level.

While a second stage runs, the transfer curve still draws the first stage only, and its label names
that stage.

A second stage also reopens topology controls the first topology cannot hear. A VCA there brings
back Knee, Range and Auto release. The Detector section is already live on every primary; the second
stage does not gate it. The reason text on each greyed control names which topologies would reopen it.

## Meters and readouts

| Readout        | Shows                                                                                               |
| -------------- | --------------------------------------------------------------------------------------------------- |
| **Grab**       | Current gain reduction, in dB                                                                       |
| **Crest**      | Peak-to-RMS distance of the output, in dB                                                           |
| **Phase**      | Stereo correlation as a signed number; zero has no sign                                             |
| **Latency**    | Delay the device is adding, in ms. Rises with **Look** and is otherwise 0.0 ms                      |
| Transfer curve | The compression curve, with the live input marked unless **Ext SC** is on. Drag it to set Threshold |
| Level history  | The last four seconds of level before and after, with the gain reduction below                      |

Watch **Crest** to see how much transient life compression is costing you. A drop of more than a few
dB usually means the attack is too fast for the source.

## Presets

16 presets in five categories — bus, vocal, drums, mastering, and creative. Loading one replaces
every control, including topology. The arrows beside the preset name step in the order the list
shows. Loading a preset is one step in the history, and one undo takes it back.

## Automation and control

Every control on this page can be automated except **Look** (Lookahead). Changing Lookahead changes
Gluten's processing latency, and Sourdaw cannot align that automation yet, so it has no automation
lane.

Automation lanes do not use the short labels the panel prints — they use longer names, and for some
controls the name is the only way to tell which lane is which:

| On the panel                                 | In automation lanes                                    |
| -------------------------------------------- | ------------------------------------------------------ |
| Link · Second stage amount                   | Stereo Link · Blend                                    |
| Auto release · Auto gain · Delta · Match     | Auto Release · Auto Makeup · Delta Listen · Gain Match |
| Input · Output · Xfmr · All buttons          | Input Gain · Output Gain · Transformer · All Buttons   |
| Color · VCA type · Feedback / Feed forward   | VCA Color · VCA Type · Feed-Forward                    |
| RMS / PEAK · Stereo / Mid / Side / Dual mono | Detection · Stereo Mode                                |
| Thrust off / med / loud · Compress / Limit   | Thrust · Limit Mode                                    |
| HPF · LPF · SC EQ toggles                    | SC HPF On · SC LPF On · SC EQ On                       |
| Style keys · Then into                       | Style · Blend Topo                                     |

Individual control moves are recorded in the history: one drag is one step, however far it travelled,
and undo restores the saved value, the sound, and the control on the panel. A history entry for a
control names it as its automation lane does.

> [!WARNING]
> **Style keys are not recorded in history.** Pressing a style key applies its changes immediately
> and cannot be undone. Loading a preset _is_ recorded and can be undone. Individual control moves
> are recorded too: one drag is one step, however far it travelled, and undo restores the saved
> value and the sound.

## See also

- [Concepts](../02-concepts.md) — device chains, parameters, and automation
- [Manual index](../README.md) — every chapter and device page
