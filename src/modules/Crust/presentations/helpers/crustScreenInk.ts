/*
 * The inks a Routing screen draws with. Forced colours replace the screen's bed but keep SVG paint, so each ink
 * names the system colour that takes its place.
 */

export const CRUST_FIGURE_CLASS_NAME = 'fill-text-primary forced-colors:fill-[CanvasText]';

export const CRUST_TAKEN_FIGURE_CLASS_NAME = 'fill-screen-reduction forced-colors:fill-[Highlight]';

export const CRUST_LINE_CLASS_NAME = 'forced-colors:stroke-[CanvasText]';

export const CRUST_GRID_CLASS_NAME = 'stroke-screen-grid forced-colors:stroke-[GrayText]';

export const CRUST_TICK_CLASS_NAME = 'stroke-choice-idle forced-colors:stroke-[CanvasText]';

/** The reference grey with a little of the label's ink, which holds 3:1 over the land's tints too. */
export const CRUST_SPLIT_CLASS_NAME =
    'stroke-[color-mix(in_srgb,var(--color-screen-label)_30%,var(--color-screen-reference))] forced-colors:stroke-[CanvasText]';

/** The screen's colour, drawn wider under a line so that the fills beneath do not wash the line out. */
export const CRUST_UNDERLAY_CLASS_NAME = 'stroke-screen forced-colors:stroke-[Canvas]';

/** A ring of the screen's colour round each glyph, so that a curve under the text breaks around it. */
export const CRUST_HALO_CLASS_NAME =
    'stroke-screen [paint-order:stroke] [stroke-linejoin:round] [stroke-width:4px] forced-colors:stroke-[Canvas]';
