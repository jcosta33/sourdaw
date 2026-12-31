// SVG paint is not replaced under forced colours, so each mark names the system colour it takes. Guides are
// the text colour thinned, the grid more than the lines that are read against a shape.
export const GRID_CLASS_NAME =
    'stroke-screen-grid forced-colors:stroke-[CanvasText] forced-colors:[stroke-opacity:0.2]';
export const STRONG_GRID_CLASS_NAME =
    'stroke-screen-grid-strong forced-colors:stroke-[CanvasText] forced-colors:[stroke-opacity:0.4]';
export const REFERENCE_CLASS_NAME =
    'stroke-screen-reference forced-colors:stroke-[CanvasText] forced-colors:[stroke-opacity:0.6]';
export const LINE_CLASS_NAME = 'stroke-device-bacteria forced-colors:stroke-[CanvasText]';
export const MARK_CLASS_NAME = 'fill-device-bacteria forced-colors:fill-[CanvasText]';
export const ANCHOR_CLASS_NAME = 'fill-text-primary forced-colors:fill-[CanvasText]';
