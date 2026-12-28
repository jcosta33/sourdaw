/**
 * The edge of a recessed part that has no border. Forced colours drop its inset shadow, so a 1px outline
 * inside the box stands for it, and a focused part draws a thicker one. Built from `forced-colors:` variants,
 * which Tailwind emits after a part's base utilities, so its own `outline-none` cannot beat the edge.
 */
export const FORCED_EDGE_CLASS_NAME =
    'forced-colors:outline-solid forced-colors:outline-1 forced-colors:-outline-offset-1 forced-colors:outline-[ButtonBorder] forced-colors:focus-visible:outline-2 forced-colors:focus-visible:-outline-offset-2 forced-colors:focus-visible:outline-[CanvasText]';
