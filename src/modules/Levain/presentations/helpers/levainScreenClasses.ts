// How the marks of the Playing screens are painted. A part's quiet tone is its colour mixed into the screen.
// Each class is written in full so that the stylesheet gets built with it.

const FORCED_STROKE = 'forced-colors:stroke-[CanvasText]';
const FORCED_FILL = 'forced-colors:fill-[CanvasText]';

export const SCREEN_LABEL_CLASS_NAME = `fill-screen-label text-caption ${FORCED_FILL}`;
export const SCREEN_VALUE_CLASS_NAME = `fill-text-primary text-caption ${FORCED_FILL}`;
export const SCREEN_DOT_CLASS_NAME = `fill-text-primary ${FORCED_FILL}`;
export const SCREEN_GRID_CLASS_NAME = `stroke-screen-grid ${FORCED_STROKE}`;
export const SCREEN_AXIS_CLASS_NAME = `stroke-screen-grid-strong ${FORCED_STROKE}`;
export const PART_FILL_CLASS_NAME = 'fill-(--part-color) forced-colors:fill-[Highlight]';
export const PART_STROKE_CLASS_NAME = 'stroke-(--part-color) forced-colors:stroke-[Highlight]';
export const REST_FILL_CLASS_NAME = `fill-[color-mix(in_srgb,var(--part-color)_var(--levain-rest-mix),var(--color-screen))] ${FORCED_FILL}`;
export const REST_STROKE_CLASS_NAME = `stroke-[color-mix(in_srgb,var(--part-color)_var(--levain-rest-mix),var(--color-screen))] ${FORCED_STROKE}`;
