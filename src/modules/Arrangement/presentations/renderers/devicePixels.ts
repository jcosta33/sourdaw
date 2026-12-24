/**
 * Which device pixels a rectangle lights. WebGPU draws without multisampling, so a quad lights the
 * pixels whose centres it covers, a centre on its left or top edge included. Both renderers put
 * closed-clip note bars on these edges, so Canvas 2D does not smear a bar over two pixels.
 */

/** The first device pixel of a span starting at `edge` device px. Adding 0 turns -0 into 0. */
export const firstDevicePixel = (edge: number): number => Math.ceil(edge - 0.5) + 0;

/** The device pixel after the last of a span ending at `edge`; a span is never under one pixel. */
export const endDevicePixel = (first: number, edge: number): number => Math.max(first + 1, Math.ceil(edge - 0.5));
