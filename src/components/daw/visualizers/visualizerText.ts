import { canvasFont, type CanvasFontSpec } from '#/utils/UI/canvasFont';

const VISUALIZER_TEXT_SIZE_PX = 11;

/** The font of the curve drawings' text: `mono` for numbers and axis figures, `sans` for words. */
export function visualizerFont(family: CanvasFontSpec['family']): string {
    return canvasFont({ family, sizePx: VISUALIZER_TEXT_SIZE_PX });
}
