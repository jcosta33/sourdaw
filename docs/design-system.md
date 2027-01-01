# Control and surface design system

Use the development-only [`/dev/control-gallery`](../src/routes/dev.control-gallery.tsx) route to inspect the live token source and the shared knob, fader, toggle, LED, meter, and display controls. The gallery uses local demo state and does not write project data.

## Tokens and surfaces

Start with the semantic custom properties in [`src/styles/tokens.css`](../src/styles/tokens.css). Apply the shared surface utilities from [`src/styles/main.css`](../src/styles/main.css) instead of introducing a new palette or one-off panel treatment.

The interface is one sheet of deep black, slightly warm metal. Every element is exactly one of five kinds, chosen before it is styled. The light theme uses the same five kinds in warm silver metal, where the fine edge of a sheet or raised element may be a soft dark line. One surface changes kind there: the control strip (`daw-control-strip`) holds tools, so in light it is a sheet, painted from `--color-strip-top` to `--color-strip-bottom`. The timeline lanes keep their paper tone in light, because clip bodies are mixed to stand off them.

| Kind     | What it is                                                                       | How it is drawn                                                                                                                                                                                    | Shared utilities                                                                                                                                                                               |
| -------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gap      | The space behind and between sheets                                              | Flat, pure `#000` in the dark theme, from `--surface-deep`. No glow, gradient or tint.                                                                                                             | None. It is the app background.                                                                                                                                                                |
| Sheet    | A panel, bar, strip, dialog or menu                                              | A quiet top-to-bottom tone from `--surface-plate-top` to `--surface-base` with one fine light edge. No bezel or thick frame. Only floating sheets carry a drop shadow, through `--shadow-sheet-*`. | `daw-panel-surface`, `daw-floating-surface`                                                                                                                                                    |
| Raised   | A header or lip pressed up out of the same sheet                                 | The same metal, at most one step lighter, with a fine light top edge. No outline all round, no shadow beneath, no change of metal colour.                                                          | `daw-header-band`, used only by the command palette header; `DawHeaderBand` and `TimelineChromeSurface` draw their own styling (see the differing styles below).                               |
| Inlay    | A screen, field, main tab list, device tile, meter or key that is on, pressed in | True black to `--color-bg-well`, dark along the top inside edge, with one fine light line along the bottom edge.                                                                                   | `daw-inset-surface`, `daw-readout-well`, `daw-control-strip`, `daw-display-surface`, `daw-empty-state-surface`, `daw-analysis-card`, `channel-inset`, `daw-key`, `daw-key-hover`, `daw-key-on` |
| Detached | A knob, fader, slider or switch cap, and nothing else                            | Its own metal, lit from above, casting a short dark shadow.                                                                                                                                        | `daw-cap` (slider thumbs and both switches), `daw-fader-cap`, `daw-fader-cap-lying`, `daw-knob-cap`                                                                                            |

Menus and dialogs are the same metal as every other sheet. The dark around them separates them, not a lighter tone. A menu row rests in the secondary text colour and takes the primary one while it is under the pointer, focused, chosen or holding its submenu open; destructive and unavailable rows keep their own tones, and lit rows and rows coloured by meaning keep their colour at rest and on keyboard focus.

An idle key is one flat tone level with its sheet, inside a seam, with no gradient, light line or border of its own; under forced colours it has a real border. A key that is pressed or on sits in the recess. The primary action is the one exception: a key filled with matte brass.

`daw-recess` is the one recess: the floor and shadow of anything pressed into a sheet, with nothing of a key about it.

`daw-flush` is the seam round a face that sits level with its sheet; it adds no fill.

Pressing in is for few things. `daw-recess` is kept for holes (fields, dropdowns, readouts, screens, sliders and faders), for keys that are on, for the active tool, and for the main tabs of a window, panel or dock: one row of main tabs per window, panel or dock, never a second row inside it. Every other chosen item lies flat: `bg-choice-fill` behind a bright `text-choice` label, with no shadow, line, lamp or glow and the same corners. `bg-choice-fill-hover` is half that fill, and an unchosen item under the pointer takes it with a brighter (dark) or darker (light) label (`CHOICE_HOVER_CLASS_NAME` in `src/components/daw/rowState.ts`). Pick-one and multi-select rows use this flat choice; a multi-select row keeps its lamp or tick. The fill is `--color-choice-fill` (dark `rgb(255 238 214 / .06)`, light `rgb(60 40 20 / .08)`).

`DawTabStrip` presses its chosen tab by default (`placement="main"`). A strip inside a tab passes `placement="nested"`, which draws it as one 26px segmented group, with the group line round it and the chosen tab flat on the choice fill inside; it stays a tab list, with the arrows for a narrow panel.

Picking one of several in a slot (the `segment` button) has no lamp and no tray. The chosen one lies flat, as above; the others draw no face and take `text-choice-idle`. `DawKeySlot` groups them and draws one line round the group; a slot with `outlined={false}` (tabs and lists) and a packed panel row (`keepKeyWidths`) have none.

An entry that can't be used (a key, choice, row, menu item or menu row) turns quiet by colour only, never by opacity. Its label and icons take `text-label-unavailable`, at least 3:1 on every ground a key lies on. What is set in a control that can't be used, the chosen option included, is a value: it stays at 4.5:1 and takes no label colour (a disabled input takes `text-text-secondary`; a chosen option takes `daw-quiet-chosen`). A ticked menu switch is not such a value: the text beside its tick is its name and turns quiet, and the tick shows its state. Under forced colours a key or menu item that can't be used is `GrayText`, and what is chosen stays `CanvasText`. A dropdown that can't be used (`DawCompactSelect`, `DawPickButton`) is the exception: it must not look usable, so its value, inline label and arrow take `text-label-unavailable`.

A checkbox or radio (`DawCompactCheckbox`, drawn by `daw-choice-box`) is a 14px `daw-recess` with a flat line all round in `--color-choice-edge`, which holds 3:1 against its sheet so an empty one can be found; only these two parts use that colour. The tick, dot and mixed bar are `--color-choice`. Under the pointer the line takes `--color-choice-idle`, and under forced colours the system's own control takes over.

`daw-key` is the resting key and `daw-key-hover` its face under the pointer. A key that is on sits in the shared recess (`daw-key-on`), and its lamp is a part of its own. A key that is on or off by itself (`aria-pressed`, or `aria-checked` on a switch or checkbox) carries `daw-lamp`, a round lamp before the label that is dark while off so the label never moves, or `daw-lamp-over`, the same lamp above the icon. Where a dot cannot fit (the small icon keys and the small `lit` latches), `daw-lamp-icon` gives the key's icon the lamp's tone while the key is on; no line is drawn on any key that is on. A mute, solo, record or play latch says it with the colour of its letter or icon. The lamp takes `--lamp`, and `daw-lamp-tone` derives it from a key's `--key-light`, so such a key keeps its own hue; a call site that colours a small key by meaning names that colour as `--lamp`, or the shared tone covers it. Letters on a small key keep their label colour, and a colour class on the icon itself wins. In light a lit dot, bulb or LED sits in a dark socket. A lit icon has none: it takes a deeper tone (`--color-lamp-icon`, `--lamp-icon-lightness`), at 3:1 or better on the pressed key. Under forced colours the icon is plain and the edge of the key says that it is on. A small icon key that is on and can't be used keeps the recess, since its icon turns quiet with it. A key that picks one of several has no lamp: the label colour says which is chosen, and the recess does too only where the key is a main tab (see above). A group that still announces its choice with `aria-pressed` keeps the lamp where its keys have room for one, except a `DawPluginChip` marked `choice`, which has none. Its small text-only keys (the snap and stretch-mode keys) show the choice by their pressed-in ground and their letters. The brass key and the transport Record key have none either; Record fills its circle. A switch has no icon to light: its copper cap (`daw-cap`) slides in a recess and uncovers a lit bulb (`daw-bulb`). `daw-brass`, with `daw-brass-hover` under the pointer and `daw-brass-pressed`, is for the primary action only, which includes the transport Play latch. Under forced colours the keys that are on and the pressed brass take a `Highlight` edge, and a chosen segment, row or tab a `Highlight` foot.

Warmth comes from brass, lamps, readouts, cap metal and text. No warmth is added to panels, gaps or empty working areas beyond the metal's own tone.

These rules bind shared tokens and new work. Older shared styles do not all follow them yet, and being absent from the list below is no proof that a style follows them. The main groups that differ are:

- Menus (`daw-floating-surface` with the shared menu shape in `src/utils/Styles/menuShape.ts`): the same plate gradient as a sheet, with a hairline border in `--color-edge-menu` (the sheet edge in dark, transparent in light) and a flat ring and offset shadow (`--shadow-sheet-menu`).
- Popovers (`daw-floating-surface`) take the menu edge and shadow. Tooltips keep the sheet edge (`--sheet-edge: var(--color-edge-sheet)`) with `--shadow-sheet-tooltip`. Both have the menus' 5px corners, and neither has an arrow: a tooltip stands 6px off its trigger unless a caller sets another gap.
- Dialogs: `daw-floating-surface` with `--shadow-sheet-dialog`, the sheet's own edge (`--sheet-edge: var(--color-edge-sheet)`) and shadow. The workspace size does not use `--surface-raised`. The scrim behind a dialog is a flat colour with no blur.
- Inlays: `daw-inset-surface` lays the inset tint (`--inset-tint-top`, `--inset-tint-bottom`) over the well tone. That tint is set in light only; `daw-control-strip` keeps its own faint tint. `daw-empty-state-surface` is filled a step lighter.
- Device faceplates and windows in `main.css`: faceplates are filled a step lighter than a sheet with an outline all round, windows are lit along the top, and many carry coloured tints and glows.
- Header bands: `DawHeaderBand` draws its own border and spacing with an optional sticky fill, and `TimelineChromeSurface` uses its own `border-b` and background tone classes. Neither uses `daw-header-band` or draws its gradient and light top edge.

The slider slot keeps one contrasting line on purpose, so that its empty part stays visible. In light it runs along the upper edge, or the left one when the slider stands, and is read against the panel. In dark it runs along the middle and is read against the slot. Inside a group that sets `--part-color`, a `Slider` fill takes that colour, unless the slider sets its own fill or is a bar that is off or can't be used. The lying fader has no fill, and the mixer faders, switches and lamps keep their own colours.

A level drawn in a list row is the exception: `Slider` with `look="bar"` is a flat 3px bar across the whole row, with no cap and, outside forced colours, no line in its slot. Its fill takes `--color-choice-idle` when the level is `off` or the bar is disabled, and keyboard focus draws a 1px `--color-ring` line round the row.

A level fader that lies across a panel is `Slider` with `look="fader"`: a 28px row holding a 4px `daw-fader-slot` groove with no fill and a 28 by 22 cap (`daw-fader-cap-lying`). The cap stays under the pointer that holds it. A disabled one turns its cap's line to `--color-fader-mark`, and keyboard focus draws a 1px `--color-ring` line round the row, 2px outside it. Like the bar, the whole row answers a Cmd or Ctrl click with a reset, and the look is horizontal only.

Compose shadows from the colour tokens (`--color-recess-cut`, `--color-shadow-edge`, `--color-light-edge`, `--color-cast-shadow`), never from literal colours, so both themes follow. Some existing shadows still write literal colours in `tokens.css`: the sheet shadows (`--shadow-sheet-*`), the recess and seam (`--shadow-recess`, `--shadow-seam`), and the knob, slider and fader caps (`--shadow-knob-cap`, `--shadow-slider-cap`, `--shadow-fader-cap`). The light theme uses the same construction.

## Colour meanings

- `--color-primary` is matte brass. It paints the primary action; the focused skip links and the error screen also use it.
- `--color-lit` means on, selected, active, in progress, drop target or lit readout, as text, icons, thin lines, lamps and narrow fills, never a large solid fill.
- The `--color-part-*` colours tell the parts of a device panel apart. A panel sets `--part-color` to one of them on the group, never to a hex and never on a single knob. The theme does not declare `--part-color`. Colour never says it alone: a name, place or shape does too.
- `--color-ring` is focus. In the dark theme it is `#4a7f80`, a 1px outline at full strength with no opacity and no other colour (cyan, peach, lavender, purple or white). It measures at least 3:1 on every dark surface, keys and slot; the lowest is the lightest raised surface, at 3.80:1.
- Resting borders and sheet edges in the dark theme are at most `rgb(255 238 214 / .055)` (`--color-border-soft`, `--color-light-edge`). An edge that is the only sign of a control or drop target keeps 3:1 with `--color-border-focus`. `--color-border-active` (0.25 cream, about 2.1:1 on the dark surfaces) is below 3:1, so it does not outline a control.
- Record, clip, solo, mute, play and selection keep their own tokens and stay distinct from brass and from each other.
- A label on a tint of its own colour takes the tint's strength from `--label-tint-share` at rest and `--label-tint-hover-share` pointed at, which each theme sets. On a search card, whose ground already has the colour, the badge takes the fainter `--card-label-tint-share`.

State never rests on colour alone, nor on a change of weight, which no class can set.

## Corners and type

Corners are 4px on keys, 4px between and 6px on panels. The smallest text is 11px. Text and numbers are set in Barlow, which the app ships; Greek and Cyrillic use the shipped Inter, and code strings (keys, ids, paths, links) stay in the system code font. Weight follows size: 500 up to 13px, 400 from 14 to 17px and 300 from 18px. The type sizes carry their weight, so no class, element or state changes it. These corner, size and weight rules bind shared tokens and new work; older screens and device faceplates do not all follow them yet.

If a smooth gradient bands on a target display, add a very low-opacity monochrome noise layer above the gradient. Keep it static, clipped to the surface, and `pointer-events: none`; check contrast and rendering cost before applying it to animated or frequently repainted surfaces. There is no shared anti-banding noise utility today, so keep any authored texture local to the surface that needs it until a shared primitive is justified.

## Shared controls

Use the existing control components and their real states:

- `RotaryKnob` for rotary values and learn/mapping feedback. Inside a group that sets `--part-color`, only its value arc takes that colour, and a knob given its own `arcColor` keeps that one. The track, cap, rim, pointer, label, value, focus line, halos and learn marks don't follow.
- `Fader` for vertical level controls.
- `DawPluginToggle` for a pressed on/off action.
- `Switch` for an on/off setting.
- `LED` for discrete status such as idle, signal, or record. Its `xs` size is the 4px lamp of a list row, with no border. Off it is flat colour with no recess, and a hollow ring under forced colours; lit it keeps the socket ring of every lit lamp, which only light shows.
- `DawMeterBar` for a live level projection.
- `DawDisplaySurface` for readouts and focused status.
- `DawTabStrip` for tabs; `size="title"` stands them in a window's title row, and a tab's `lamp` marks it with a lamp whose label is read while it is on.
- `DawPickButton` for a recessed field that shows a value and opens a menu or popover to pick another.
- `DawInfoTip` for a fact that doesn't earn a line of its own: a quiet info icon beside the name, whose tooltip opens by hover, keyboard focus or a press.
- `DawValueReadout` for a value set by dragging or typing that reads large under its caption, with no knob, fader or card; `ValueField` is the compact field. Both take their drag and step keys from the same gesture.
- `DawCompactInput` and `DawCompactSelect` with `size="sidebar"` for a 26px field or dropdown in a side panel.
- `DawCompactSelect` with `size="slot"` for a 26px dropdown in a row of controls. `inlineLabel` puts a short quiet word inside its recess before the value: a press on it opens the list, focus rings the whole recess, and it names the control unless the caller does.
- `DawSegmentGroup` for one of a few choices side by side. It is a radio group: one tab stop, and the arrow keys choose. Parts share the full width; `fit="content"` makes each as wide as its label. A part may carry a 12px icon before its label. A part that can't be used is skipped by the arrows and turns quiet (`GrayText` under forced colours), unless it is the chosen one, which stays bright; its `disabledReason` is its tooltip and description.
- `DropdownMenuSegmentRow` for a menu row with a name and a few choices side by side. It is drawn like `DawSegmentGroup`, its parts are the menu's own radio items, and choosing one leaves the menu open.
- `DawSwatchRow` for picking a colour from square chips; `spread` sets them across the full width.
- `DawFoldRow` for a row that folds a section away, with an optional value at its end.
- `DeviceKnob` with `size="card"` for a 36px knob with its name and value on a device card.

Keep shared controls presentation-only. Pass values and callbacks through props; stores, use cases, and project writes stay with the owning module. For shadcn components, adapt the existing primitive in `src/components/ui/` with a CVA variant and token-based styles. Do not create a parallel component for a visual variation or accumulate long utility-class overrides at each call site.

## Fader travel

For an amplitude fader with a unity point and headroom above it, opt into the shared audio mapping with `valueScale="gain"`, bounds that include `0` and `1`, and `unityValue={1}`. The continuous monotone curve places unity at 70% of the travel, keeps true silence at the bottom, and leaves the upper endpoint unchanged. Fader callbacks still report the original linear amplitude; gesture, keyboard, and project-write semantics do not change. The unconfigured generic `Fader` remains linear.

For an existing decibel-valued control, use `valueScale="decibels"` and keep its admitted `min` and `max`. For example, `-70…+6 dB` remains the range; do not change that minimum to manufacture the 70% marker. The control maps those decibel values through amplitude for display travel and announces the truthful dB value to assistive technology. The Master and track mixer faders store and emit linear amplitude from hard zero to `FADER_MAX_GAIN`; their visual unity marker sits at 70%. The microphone level fader stores linear gain from silence to unity, so its 0 dB mark sits at the top; it has no above-unity headroom.

## Gallery

Open `/dev/control-gallery` while running the development app. The route returns not found in production. Its token list is parsed from `tokens.css`, so the page stays aligned with the actual declarations rather than a second hand-maintained inventory.
