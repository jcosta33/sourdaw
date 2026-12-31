/*
 * The inks a Routing screen draws with. Forced colours replace the screen's bed but keep SVG paint, so each ink
 * names the system colour that takes its place.
 */

export const CRUST_FIGURE_CLASS_NAME = 'fill-text-primary forced-colors:fill-[CanvasText]';

export const CRUST_TAKEN_FIGURE_CLASS_NAME = 'fill-screen-reduction forced-colors:fill-[Highlight]';

export const CRUST_LINE_CLASS_NAME = 'forced-colors:stroke-[CanvasText]';

export const CRUST_GRID_CLASS_NAME = 'stroke-screen-grid forced-colors:stroke-[GrayText]';

export const CRUST_TICK_CLASS_NAME = 'stroke-choice-idle forced-colors:stroke-[CanvasText]';

/** A ring of the screen's colour round each glyph, so that a curve under the text breaks around it. */
export const CRUST_HALO_CLASS_NAME =
    'stroke-screen [paint-order:stroke] [stroke-linejoin:round] [stroke-width:4px] forced-colors:stroke-[Canvas]';
