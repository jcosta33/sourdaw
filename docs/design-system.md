# Control and surface design system

Use the development-only [`/dev/control-gallery`](../src/routes/dev.control-gallery.tsx) route to inspect the live token source and the shared knob, fader, toggle, LED, meter, and display controls. The gallery uses local demo state and does not write project data.

## Tokens and surfaces

Start with the semantic custom properties in [`src/styles/tokens.css`](../src/styles/tokens.css). Apply the shared surface utilities from [`src/styles/main.css`](../src/styles/main.css) instead of introducing a new palette or one-off panel treatment.

The interface is one sheet of deep black, slightly warm metal. Every element is exactly one of five kinds, chosen before it is styled. The light theme uses the same five kinds in warm paper-toned metal, where the fine edge of a sheet or raised element may be a soft dark line.

| Kind     | What it is                                                                                                              | How it is drawn                                                                                                                           | Shared utilities                                                                                                                                                                               |
| -------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gap      | The space behind and between sheets                                                                                     | Flat, pure `#000` in the dark theme, from `--surface-deep`. No glow, gradient or tint.                                                    | None. It is the app background.                                                                                                                                                                |
| Sheet    | A panel, bar, strip, dialog or menu                                                                                     | A quiet top-to-bottom tone from `--surface-plate-top` to `--surface-base` with one fine light edge. No bezel, thick frame or drop shadow. | `daw-panel-surface`, `daw-floating-surface`                                                                                                                                                    |
| Raised   | A header or lip pressed up out of the same sheet                                                                        | The same metal, at most one step lighter, with a fine light top edge. No outline all round, no shadow beneath, no change of metal colour. | `daw-header-band`                                                                                                                                                                              |
| Inlay    | A screen, field, tab list, device tile, meter, pressed key, or selected row of a list you pick several from, pressed in | True black to `--color-bg-well`, dark along the top inside edge, with one fine light line along the bottom edge.                          | `daw-inset-surface`, `daw-readout-well`, `daw-control-strip`, `daw-display-surface`, `daw-empty-state-surface`, `daw-analysis-card`, `channel-inset`, `daw-key`, `daw-key-hover`, `daw-key-on` |
| Detached | A knob, fader, slider or switch cap, and nothing else                                                                   | Its own metal, lit from above, casting a short dark shadow.                                                                               | `daw-cap` (slider thumbs and both switches), `daw-fader-cap`, `daw-knob-cap`                                                                                                                   |

Menus and dialogs are the same metal as every other sheet. The dark around them separates them, not a lighter tone.

An idle key is one flat tone level with its sheet, inside a seam, with no gradient, light line or border of its own; under forced colours it has a real border. A key that is pressed or on sits in the recess. The primary action is the one exception: a key filled with matte brass.

`daw-recess` is the one recess: the floor and shadow of anything pressed into a sheet, with nothing of a key about it.

`daw-flush` is the seam round a face that sits level with its sheet; it adds no fill.

Picking one of several in a slot (the `segment` button) has no lamp and no tray. The chosen one lies flat on `--color-choice-fill` and its label takes `text-choice`; the others draw no face and take `text-choice-idle`. `DawKeySlot` groups them and draws one line round the group; a slot with `outlined={false}` (tabs and lists) and a packed panel row (`keepKeyWidths`) have none. The chosen row of a list you pick one from lies flat on the same fill.

A key, choice, menu entry or row that can't be used gives its label and icons `text-label-unavailable`, at least 3:1 on every ground a key lies on. What is set in a control that can't be used, the chosen option included, is a value: it stays at 4.5:1.

A checkbox or radio (`DawCompactCheckbox`, drawn by `daw-choice-box`) is a 14px `daw-recess` with a flat line all round in `--color-choice-edge`, which holds 3:1 against its sheet so an empty one can be found; only these two parts use that colour. The tick, dot and mixed bar are `--color-choice`. Under the pointer the line takes `--color-choice-idle`, and under forced colours the system's own control takes over.

`daw-key` is the resting key and `daw-key-hover` its face under the pointer. A key that is on sits in the shared recess (`daw-key-on`), and its lamp is a part of its own. A key that is on or off by itself (`aria-pressed`, or `aria-checked` on a switch or checkbox) carries `daw-lamp`, a round lamp before the label that is dark while off so the label never moves, or `daw-lamp-over`, the same lamp above the icon. Where a dot cannot fit, and on the strip latches, `daw-lamp-line` draws a short line above the foot while the key is on. The lamp takes `--lamp`, and `daw-lamp-tone` derives it from a key's `--key-light`. In light a lit lamp sits in a dark socket. A radio or a tab, one of several, has no lamp: the recess or the flat fill and the label colour say which is chosen. A group that still announces its choice with `aria-pressed` keeps the lamp, except a `DawPluginChip` marked `choice`, which has none. The brass key and the transport Record key have none either; Record fills its circle. A switch has no line: its copper cap (`daw-cap`) slides in a recess and uncovers a lit bulb (`daw-bulb`). `daw-brass`, with `daw-brass-hover` under the pointer and `daw-brass-pressed`, is for the primary action only, which includes the transport Play latch. Under forced colours the keys that are on and the pressed brass take a `Highlight` edge, and a chosen segment, row or tab a `Highlight` foot.

Warmth comes from brass, lamps, readouts, cap metal and text. No warmth is added to panels, gaps or empty working areas beyond the metal's own tone.

These rules bind shared tokens and new work. Older shared styles do not all follow them yet, and being absent from the list below is no proof that a style follows them. The main groups that differ are:

- Inlays: `daw-control-strip` lays a faint light tint over the well tone, `daw-inset-surface` does so in the light theme, and `daw-empty-state-surface` is filled a step lighter.
- Device faceplates and windows in `main.css`: faceplates are filled a step lighter than a sheet with an outline all round, windows are lit along the top, and many carry coloured tints and glows.

The slider slot keeps one contrasting line on purpose, so that its empty part stays visible. In light it runs along the upper edge, or the left one when the slider stands, and is read against the panel. In dark it runs along the middle and is read against the slot.

Compose shadows from the colour tokens (`--color-recess-cut`, `--color-shadow-edge`, `--color-light-edge`, `--color-cast-shadow`), never from literal colours, so both themes follow. The light theme uses the same construction.

## Colour meanings

- `--color-primary` is matte brass. It paints the primary action; the focused skip links and the error screen also use it.
- `--color-lit` means on, selected, active, in progress, drop target or lit readout, as text, icons, thin lines, lamps and narrow fills, never a large solid fill.
- `--color-ring` is focus.
- Record, clip, solo, mute, play and selection keep their own tokens and stay distinct from brass and from each other.

State never rests on colour alone, nor on a change of weight. That binds new work; some older selected rows still differ by weight only.

## Corners and type

Corners are 4px on keys, 4px between and 6px on panels. The smallest text is 11px. Weights are 400 for body, captions and numbers, 450 for labels, names and buttons, and 500 for titles, with nothing heavier. Set them through the shared weight tokens. These corner, size and weight rules bind shared tokens and new work; older screens and device faceplates do not all follow them yet.

If a smooth gradient bands on a target display, add a very low-opacity monochrome noise layer above the gradient. Keep it static, clipped to the surface, and `pointer-events: none`; check contrast and rendering cost before applying it to animated or frequently repainted surfaces. There is no shared anti-banding noise utility today, so keep any authored texture local to the surface that needs it until a shared primitive is justified.

## Shared controls

Use the existing control components and their real states:

- `RotaryKnob` for rotary values and learn/mapping feedback.
- `Fader` for vertical level controls.
- `DawPluginToggle` for a pressed on/off action.
- `Switch` for an on/off setting.
- `LED` for discrete status such as idle, signal, or record.
- `DawMeterBar` for a live level projection.
- `DawDisplaySurface` for readouts and focused status.

Keep shared controls presentation-only. Pass values and callbacks through props; stores, use cases, and project writes stay with the owning module. For shadcn components, adapt the existing primitive in `src/components/ui/` with a CVA variant and token-based styles. Do not create a parallel component for a visual variation or accumulate long utility-class overrides at each call site.

## Fader travel

For an amplitude fader with a unity point and headroom above it, opt into the shared audio mapping with `valueScale="gain"`, bounds that include `0` and `1`, and `unityValue={1}`. The continuous monotone curve places unity at 70% of the travel, keeps true silence at the bottom, and leaves the upper endpoint unchanged. Fader callbacks still report the original linear amplitude; gesture, keyboard, and project-write semantics do not change. The unconfigured generic `Fader` remains linear.

For an existing decibel-valued control, use `valueScale="decibels"` and keep its admitted `min` and `max`. For example, `-70…+6 dB` remains the range; do not change that minimum to manufacture the 70% marker. The control maps those decibel values through amplitude for display travel and announces the truthful dB value to assistive technology. The Master and track mixer faders store and emit linear amplitude from hard zero to `FADER_MAX_GAIN`; their visual unity marker sits at 70%. The microphone level fader stores linear gain from silence to unity, so its 0 dB mark sits at the top; it has no above-unity headroom.

## Gallery

Open `/dev/control-gallery` while running the development app. The route returns not found in production. Its token list is parsed from `tokens.css`, so the page stays aligned with the actual declarations rather than a second hand-maintained inventory.
