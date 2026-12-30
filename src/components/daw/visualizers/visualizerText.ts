import { canvasFont, type CanvasFontSpec } from '#/utils/UI/canvasFont';
import { resolveToken } from '#/utils/UI/resolveToken';

const VISUALIZER_TEXT_SIZE_PX = 11;

/**
 * The one colour of the curve drawings' text. A drawing whose ground is dark in every theme passes
 * its canvas, marked as a dark surface, to get the dark value.
 */
export function visualizerLabelColor(darkCanvas?: HTMLCanvasElement): string {
    return resolveToken('--color-text-secondary', '#c4bfb9', darkCanvas);
}

/** The font of the curve drawings' text: `mono` for numbers and axis figures, `sans` for words. */
export function visualizerFont(family: CanvasFontSpec['family']): string {
    return canvasFont({ family, sizePx: VISUALIZER_TEXT_SIZE_PX });
}
