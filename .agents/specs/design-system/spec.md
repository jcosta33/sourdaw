---
type: spec
id: SPEC-design-system
title: True-black skeuomorphic design system
status: in-progress
owner: The Sourdaw team
sources:
    - self
---

# True-black skeuomorphic design system

## Intent

Give every Sourdaw surface one shared token set — surface elevation, border tiers, signal
and state colors, pastel accents, typography, and edge-lighting rules — so a new panel,
plugin, or control draws from tokens instead of hand-picked values, on a `#000` canvas where
every element reads as part of one sheet of metal.

## Non-goals

- Per-plugin visual identity (color assignments, accent palettes per plugin).
- Layout primitives (`Stack`, `Row`, `Grid`).
- Keyboard-shortcut design.
- Accessibility guidelines beyond the contrast targets stated here.

## Requirements

These criteria are targets, and this spec is still in progress. A criterion can be unmet even where
it does not say so; known gaps are named where they matter.

### AC-001 — The token set is defined in theme

Every surface, border, signal, state, accent, and typography value must be defined as a
`@theme` CSS variable in the global stylesheet.

Verify with: `manual` — open `src/styles/main.css` and confirm each surface, border, signal, accent, and typography token resolves

### AC-002 — Surface colors resolve through variables

Every surface-color use in component code must resolve through a CSS variable, with no
hard-coded surface hex in TSX.

Verify with: `manual` — grep TSX sources for raw surface hex literals and confirm none remain

### AC-003 — Every element is one of five kinds of metal

The interface must read as one sheet of deep black, slightly warm metal, in which every element is
exactly one of five kinds, chosen before it is styled. The light theme must use the same five kinds
in warm paper-toned metal, where the fine edge of a sheet or raised element may be a soft dark
line.

- Gap, the space behind and between sheets: flat, pure `#000` in the dark theme, with no glow,
  gradient, or tint.
- Sheet, a panel, bar, strip, dialog, or menu: a quiet top-to-bottom tone from
  `--surface-plate-top` to `--surface-base` with one fine light edge, and no bezel or thick frame.
  Only floating sheets carry a drop shadow, through `--shadow-sheet-*`. Menus and dialogs are the
  same metal, separated by the dark around them rather than a lighter tone.
- Raised, a header or lip pressed up out of the same sheet: the same metal, at most
  one step lighter, with a fine light top edge, and no outline all round, shadow beneath, or change
  of metal colour.
- Inlay, a screen, field, main tab list, device tile, meter, or key that is on, pressed in: true black to
  `--color-bg-well`, dark along the top inside edge, with one fine light line along the bottom edge. Every other
  chosen item, rows included, lies flat on `--color-choice-fill` with a bright `text-choice` label.
- Detached, knob, fader, slider, and switch caps only: their own metal, lit from above, casting a
  short dark shadow.

A key is an inlay whose face sits level with the sheet: one flat tone inside a seam, with no
gradient or border of its own, no light line beyond the shared seam's, and no lighter than its sheet
at the top; under forced colours it has a real border. The primary action is the one exception, a key filled with matte
brass. Warmth must come from brass, lamps, readouts, cap metal, and text; no warmth is added to
panels, gaps, or empty working areas beyond the metal's own tone.

Older shared styles do not all meet this yet; `docs/design-system.md` lists the main groups.

Verify with: `manual` — render the component gallery in both themes and confirm each element is one of the five kinds and meets that kind's requirements, keys other than the primary action are one flat tone no lighter than their sheet at the top, and panels, gaps, and empty working areas carry no warmth beyond the metal's own tone

### AC-004 — Signal colors follow DAW conventions

Solo, mute, record-arm, playback-active, and selection must each render from the defined
signal tokens (solo yellow from `--color-letter-solo`, mute pink from `--color-letter-mute`,
record red, playback green, selection blue). Solo and
mute must stay distinct and must not be told apart by colour alone: each key carries its own letter.
Brass (`--color-primary`) must paint the primary action; the focused skip links and the error screen
are the only other uses. Lit (`--color-lit`) must mean on, selected, active, in
progress, drop target, or lit readout, and never fill a large area.

The mix-analysis track list marks Solo in the peach accent and Mute in a neutral badge, a muted
Toaster pad says Mute in quiet text on the pad, and the clip inspector's Muted checkbox takes the
orange accent.

Verify with: `manual` — toggle each transport/track state and confirm it matches its signal token

### AC-005 — Signal and state contrast meets WCAG AA

Each signal and state color must meet a 4.5:1 contrast ratio against the default surface. Bypass
is exempt: it uses the disabled text color to read as off.

Verify with: `manual` — run a contrast checker on every signal/state token against `--surface-default`

### AC-006 — A gallery demonstrates every token

A component-gallery page must demonstrate every token and skeuomorphic technique in one
place.

Verify with: `manual` — open the component-gallery route and confirm each token and technique is shown

### AC-007 — Each control type carries its design specification

Every control in the inventory — knobs (24/40/72px three-style hybrid with conic-gradient value
arc, 270° sweep, center detent on pan), faders, toggle buttons, LED indicators, transport,
meters, displays, waveform, piano-roll, automation, and spectrum views — must be defined with
its concrete design constraints, not collapsed into a single "show every token" gallery line.

Verify with: `manual` — open the component inventory and confirm every control type lists its style, sizes, states, and gradient/arc recipe

### AC-008 — Faders and sliders follow the physical-throw model

A vertical fader must emulate the 100mm throw as a 160–200px track height with a 22px dark
slot, a detached cap that rides over the slot and carries a colour line, a logarithmic dB scale
(+12 to -∞ with 0 dB at ~70% travel), an adjacent green/yellow/red level meter, and horizontal
sliders at 80–120px × 6px.

The shared fader does not meet this yet: by default it is 150px tall with a +6 dB maximum and a 4px
slot (22px asked). Nor does the shared slider: its slot is 3px wide (6px asked).

Verify with: `manual` — render a fader and confirm track height, slot width, detached cap riding over the slot, dB markings with unity at ~70%, meter thresholds, and horizontal-slider dimensions

### AC-009 — Transport controls follow their spec

Transport controls must use the universal icon set in a full-width bar with monospace LED-style
18–24px BPM/position displays.

Verify with: `manual` — exercise the transport; confirm icon set and display font/size match the spec

### AC-010 — Mouse-first interaction follows the drag and modifier model

Controls must use vertical drag with the cursor hidden via Pointer Lock, 200–300px mapping the
full range and Shift fine mode at 4:1–10:1, faders using relative (not jump-to-click) motion with
a 3–5px drag threshold, plus the cross-DAW modifier conventions (Shift fine, double-click reset
or text entry, Alt/Option reset, scroll-to-adjust) and instant parameter-readout feedback.

Verify with: `manual` — drag a knob and a fader and confirm vertical-drag, pointer-lock cursor hide, sensitivity, relative fader motion, drag threshold, modifier behaviors, and the instant value readout

### AC-011 — Panel layout uses dividers, minimum sizes, and named presets

The panel layout must use draggable dividers with resize-cursor affordance, enforce minimum
panel sizes (≈150–200px sidebars, ≈100px bottom panels), switch views instantly (no animation),
read elevation through the surface tokens with gradient-edge borders, and persist named layout
presets (screensets) as serialized JSON.

Verify with: `manual` — drag a divider to its minimum, switch views, and save/restore a named preset; confirm instant switching, minimum-size enforcement, and persisted JSON

### AC-012 — Skeuomorphic recipes are specified beyond the high-level technique

The system must define the concrete CSS recipes: matte satin brass on the primary action, with the
focused skip links and the error screen as the only other uses, and a light-from-above model exposed
as the `--color-light-edge` and `--color-shadow-edge` custom properties, whose edge cues recessed
elements reverse.

Verify with: `manual` — inspect the primary action and the surface utilities and confirm the matte brass appears nowhere else but the focused skip links and the error screen, and the `--color-light-edge`/`--color-shadow-edge` model is present

### AC-013 — Track-color palette and source palettes are defined

The token set must define the 16 representative track colors as hex and the named pastel-accent
tokens (e.g. `--accent-coral #FF5F80`, `--accent-teal #4CB8B8`, `--accent-amber #E0AA2A`), and
record the surveyed source palettes (Bitwig 27-color image extraction, Logic 96-color 24×4 grid)
the selection draws from.

Verify with: `manual` — confirm the 16 track-color hexes and the named accent tokens resolve, and the source-palette survey is recorded

### AC-014 — Typography defines stacks, scale, weight, and text tiers

Typography must specify the exact font stacks (the shipped Barlow for text and numbers, with the
shipped Inter for Greek and Cyrillic and the system fonts as fallback), the small-size scale (11px
minimum for labels and values, 12–13px headers, 18–24px transport), the weight for each size (500
up to 13px, 400 from 14 to 17px, 300 from 18px; no class, element or state changes it), and the
three text-color tiers (`--color-text-primary`, `--color-text-secondary`,
`--color-text-tertiary`).

Older screens and device faceplates still set some text below 11px.

Verify with: `manual` — confirm the UI and mono font stacks, the size steps, the weight of each size, and the three text-color tiers resolve from tokens

### AC-015 — Implementation status records what exists and where the gaps live

The spec must record its implementation status: which utilities and tokens exist today
(`daw-panel-surface`/`daw-inset-surface` in `src/styles/main.css`, tokens in `tokens.css`), what is
done well (shared sheet and inlay edges via `@utility`), where the code does not yet meet AC-003 (the main
groups are listed in `docs/design-system.md`), and a pointer to the not-implemented and needs-refactoring items.

Verify with: `manual` — read the implementation-status section and confirm it names the existing utilities/tokens, the done-well assessment, the AC-003 gap, and a pointer to the gap inventory, and that each entry in the list in `docs/design-system.md` is still true

### AC-016 — Level meters follow the named ballistics

Level meters must draw the instantaneous digital peak on the -60 to 0 dB scale (with colour
steps at -12 dB and -3 dB), a dimmed VU/RMS layer behind it, a segmented-LED overlay (2 px lit /
1 px gap, hidden under forced colours), a 5 px width, and a 1.5 px peak-hold line that holds
for 1.5 s and then falls linearly in amplitude at 1.2/s (elapsed time, equal to 0.02/frame at
60 Hz) with per-frame elapsed time clamped to [0, 100] ms so 60 Hz and 120 Hz displays fall at
the same rate and pauses do not jump the peak.

Verify with: `manual` — drive a meter and confirm its ballistics, 1.5 s hold, 1.5 px peak-hold line, elapsed-time fall, LED gaps, and 5 px width match the spec

### AC-017 — Visualizers render on Canvas with their coloring and scaling

Waveform, piano-roll, and spectrum views must render on Canvas with their stated coloring and
scaling.

Verify with: `manual` — open each visualizer and confirm Canvas rendering, coloring, and scaling match the spec

### AC-018 — Controls expose a right-click context menu, and text entry suppresses single-letter shortcuts

A knob/fader right-click menu must offer Set to Default, Type In Value, Copy Value, Paste Value,
Assign MIDI Controller, and Show Automation Lane; a clip right-click menu must offer Cut, Copy,
Paste, Duplicate, Delete, Rename, Color, Split, Reverse, and Quantize. While a text input is
active (including Type In Value entry), single-letter shortcuts must be suppressed — only
modifier+key shortcuts may fire.

Verify with: `manual` — right-click a knob/fader and a clip and confirm each menu lists its items; focus a text input and confirm single-letter shortcuts do not fire while modifier chords still do

### AC-019 — Parameter feedback follows the stated timing model

Hovering a parameter must update a status-bar readout ("Parameter Name: Value Unit") with zero
delay (Ableton Info-View style); floating tooltips must appear only after a 300–500ms hover
delay; and during an active adjustment the value display must remain visible near the control.

Verify with: `manual` — hover a control and confirm the status bar updates instantly; keep hovering and confirm the tooltip appears after 300–500ms; drag a control and confirm the value display stays visible throughout

### AC-020 — VU-style layer follows symmetrical 300 ms exponential ballistics

The dimmed VU/RMS layer rendered behind the digital peak in `LevelMeter` (via `VUMeter`) must
use symmetrical 300 ms exponential rise and fall time constants (`1 - exp(-deltaTime / 0.3)`),
driven by elapsed time in seconds (with `LevelMeter` clamping per-frame elapsed time to
[0, 100] ms), distinct from the instantaneous digital-peak layer in AC-016. No separate
selectable VU mode is exposed.

Verify with: `manual` — drive a level meter and confirm the dimmed VU/RMS layer rises and falls symmetrically with ~300 ms exponential smoothing and visibly lags the instantaneous digital peak

### AC-021 — Tailwind/shadcn implementation recipes are specified

The system must define the Tailwind v4 / shadcn implementation recipes: `@utility` definitions for
`channel-inset` and `glow-active` (the last using `color-mix` against
`--glow-color`); the directive that shadcn components are modified directly (copy-paste, not a
dependency) — the Slider replaced by a custom audio fader and Toggle extended with the inverted
press states; `data-[state=on]` selectors for state-dependent styling; and the performance hints
`will-change: transform` plus `contain: layout style paint` on meters, knobs during drag, and the
playhead.

No code uses `data-[state=on]` selectors yet, and meters, knobs and the playhead carry neither
performance hint.

Verify with: `manual` — inspect the stylesheet and confirm both `@utility` recipes, the `data-[state=on]` usage, and the `will-change`/`contain` hints on meters, knobs, and the playhead are present

### AC-022 — Border-tier and signal/state values come from the tokens

`src/styles/tokens.css` must be the only source of the border-tier and signal/state color
values. Tests hold contrast and distance for the record, clip, solo, mute, play and selection
colors, and distance also for the primary and lit colors. The border tiers have no contrast or
distance test.

Some components still write literal signal colours, such as the canvas fallbacks.

Verify with: `manual` — confirm the border-tier and signal/state colors resolve from `tokens.css` and that the token tests pass

### AC-023 — Skeuomorphic surfaces carry the anti-banding and motion recipe details

Skeuomorphic surfaces must layer a noise texture at 2–3% opacity over solid dark colors to prevent
color banding, use a 4–6px border-radius, and apply 150–300ms easing transitions on hover
states.

No shared noise layer exists yet, and not every surface uses that radius.

Verify with: `manual` — inspect a skeuomorphic surface and confirm the 2–3% noise overlay, the 4–6px border-radius, and the 150–300ms hover transition are present

## Open questions

- [ ] (non-blocking) Whether to expand contrast targets into a fuller accessibility spec later.
- [ ] (non-blocking) (deferred-gap from intake/audit-deferred-fixes.md) Group F — UI render-scoping refactor (ChatPanel split, PianoRoll selectors, layout). This is a React re-render-performance concern adjacent to, but distinct from, this token/control design system — it covers component re-render scoping, not visual tokens. Carry the substantive detail for whoever owns it: (F1, I-16) `ChatPanel` splits into per-message components — extract `MessageItem({ messageId })` that reads `useStoreSelector(chatStore, (s) => s.messages.find((m) => m.id === messageId), (a, b) => a === b)` so only the streaming message re-renders per token; `ChatPanel` subscribes only to the message **list** (id order), and individual content updates do not re-render the panel; markdown parsing is cached via a module-level `Map<string, ReactElement>` keyed by `${messageId}:${content.length}` with simple LRU eviction bounded to ~200 entries. (F2, I-27) `PianoRoll` replaces its two `useStore` calls with three `useStoreSelector` calls — active clip's notes `(s) => s.notesByClipId[activeClipId] ?? EMPTY_NOTES` (stable empty-array sentinel), active clip's CC (same shape), and selected track `(s) => s.tracks.find((t) => t.id === selectedTrackId) ?? null` — each with a shallow-equal `equalityFn`, so editing a note on a different clip does not re-render `PianoRoll`. Acceptance is render-profiling: streaming a 50-message chat re-renders only the streaming `MessageItem` (not `ChatPanel`); editing notes on Clip A while Clip B is active does not re-render `PianoRoll`.

## Affected areas

- `src/styles/main.css` (`@theme` tokens and `@utility` skeuomorphic helpers)
- `src/styles/tokens.css` (typography and base color variables)
- the component-gallery view

## Dropped from sources

- Per-plugin identity assignments — owned by a separate plugin-identity spec.
- Layout primitives and their migration — owned by separate layout-component specs.
- A specific panel-management library choice (Dockview / Golden Layout) — design rationale behind AC-011, not a requirement on the chosen library.
- Keyboard-shortcut conventions (single-letter transport, Cmd/Ctrl chords, 1–9 screenset recall) — interaction design out of token scope. Note: the source's broader "Interaction design patterns for mouse-first control" section (vertical drag, pointer lock, sensitivity, relative fader motion, and the mouse modifier conventions) was wrongly subsumed under this drop; it is restored as AC-010. Only the keyboard-shortcut portion remains dropped.
- The cross-DAW panel-layout survey (Bitwig three-view/Display Profiles, Logic Screensets 1–9, Ableton Session/Arrangement dual-view, Cubase zone system) — background informing AC-011, not a requirement.
