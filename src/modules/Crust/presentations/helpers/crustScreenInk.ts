/*
 * The inks a Routing screen draws with. Forced colours replace the screen's bed but keep SVG paint, so each ink
 * names the system colour that takes its place.
 */

export const CRUST_FIGURE_CLASS_NAME = 'fill-text-primary forced-colors:fill-[CanvasText]';

export const CRUST_TAKEN_FIGURE_CLASS_NAME = 'fill-screen-reduction forced-colors:fill-[Highlight]';

export const CRUST_LINE_CLASS_NAME = 'forced-colors:stroke-[CanvasText]';

export const CRUST_GRID_CLASS_NAME = 'stroke-screen-grid forced-colors:stroke-[GrayText]';

export const CRUST_TICK_CLASS_NAME = 'stroke-choice-idle forced-colors:stroke-[CanvasText]';
