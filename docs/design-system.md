# Control and surface design system

Use the development-only [`/dev/control-gallery`](../src/routes/dev.control-gallery.tsx) route to inspect the live token source and the shared knob, fader, toggle, LED, meter, and display controls. The gallery uses local demo state and does not write project data.

## Tokens and surfaces

Start with the semantic custom properties in [`src/styles/tokens.css`](../src/styles/tokens.css). Apply the shared surface utilities from [`src/styles/main.css`](../src/styles/main.css) instead of introducing a new palette or one-off panel treatment.

Panels are flat near-black plates with a hairline edge. Controls, screens and wells are cut into the plate: a dark inner shadow, a dark edge line and a faint lip of light below. Nothing sticks out. Only floating surfaces (menus, popovers, dialogs) cast a shadow, so they separate from what is behind them.

| Depth    | Utilities                                                                                                                                            |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plate    | `daw-panel-surface`, `daw-header-band`                                                                                                               |
| Recessed | `daw-inset-surface`, `daw-readout-well`, `daw-control-strip`, `daw-display-surface`, `daw-empty-state-surface`, `daw-analysis-card`, `channel-inset` |
| Floating | `daw-floating-surface`                                                                                                                               |

A display face is a recessed screen.

Compose shadows from the colour tokens (`--color-recess-cut`, `--color-shadow-edge`, `--color-light-edge`, `--color-cast-shadow`), never from literal colours, so both themes follow. The light theme uses the same construction.

## Colour meanings

- `--color-primary` is matte brass. It paints the primary action only.
- `--color-lit` means on, selected, active, in progress, drop target or lit readout, as text, icons, thin lines, lamps and narrow fills, never a large solid fill.
- `--color-ring` is focus.
- Record, clip, solo, mute, play and selection keep their own tokens and stay distinct from brass and from each other.

State never rests on colour alone, nor on a change of weight.

## Corners and type

Corners are 3px on keys, 4px between and 5px on panels. The smallest text is 11px. Weights are 400 for body, captions and numbers, 450 for labels, names and buttons, and 500 for titles, with nothing heavier. Set them through the shared weight tokens. These corner, size and weight rules bind shared tokens and new work; older screens and device faceplates do not all follow them yet.

If a smooth gradient bands on a target display, add a very low-opacity monochrome noise layer above the gradient. Keep it static, clipped to the surface, and `pointer-events: none`; check contrast and rendering cost before applying it to animated or frequently repainted surfaces. There is no shared anti-banding noise utility today, so keep any authored texture local to the surface that needs it until a shared primitive is justified.

## Shared controls

Use the existing control components and their real states:

- `RotaryKnob` for rotary values and learn/mapping feedback.
- `Fader` for vertical level controls.
- `DawPluginToggle` for a pressed on/off action.
- `LED` for discrete status such as idle, signal, or record.
- `DawMeterBar` for a live level projection.
- `DawDisplaySurface` for readouts and focused status.

Keep shared controls presentation-only. Pass values and callbacks through props; stores, use cases, and project writes stay with the owning module. For shadcn components, adapt the existing primitive in `src/components/ui/` with a CVA variant and token-based styles. Do not create a parallel component for a visual variation or accumulate long utility-class overrides at each call site.

## Fader travel

For an amplitude fader with a unity point and headroom above it, opt into the shared audio mapping with `valueScale="gain"`, bounds that include `0` and `1`, and `unityValue={1}`. The continuous monotone curve places unity at 70% of the travel, keeps true silence at the bottom, and leaves the upper endpoint unchanged. Fader callbacks still report the original linear amplitude; gesture, keyboard, and project-write semantics do not change. The unconfigured generic `Fader` remains linear.

For an existing decibel-valued control, use `valueScale="decibels"` and keep its admitted `min` and `max`. For example, `-70…+6 dB` remains the range; do not change that minimum to manufacture the 70% marker. The control maps those decibel values through amplitude for display travel and announces the truthful dB value to assistive technology. The Master and track mixer faders store and emit linear amplitude from hard zero to `FADER_MAX_GAIN`; their visual unity marker sits at 70%. The microphone level fader stores linear gain from silence to unity, so its 0 dB mark sits at the top; it has no above-unity headroom.

## Gallery

Open `/dev/control-gallery` while running the development app. The route returns not found in production. Its token list is parsed from `tokens.css`, so the page stays aligned with the actual declarations rather than a second hand-maintained inventory.
