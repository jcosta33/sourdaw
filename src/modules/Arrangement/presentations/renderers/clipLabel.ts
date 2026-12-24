/**
 * Clip name label typography, fitting and placement.
 *
 * Both timeline backends draw the clip name from these values so a user switching renderers reads
 * the same thing in the same place. A name too long for its clip ends in an ellipsis; a clip
 * narrower than the inset pair draws nothing. The label is placed relative to the clip's own left
 * edge, so it scrolls out of view with the clip rather than staying pinned to the viewport.
 */

const LABEL_FONT_STACK = '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';

/** Font of the clip name and of the lane, folder and take text, in Canvas 2D shorthand. */
export const CLIP_LABEL_FONT = `450 11px ${LABEL_FONT_STACK}`;

export const GENERATING_LABEL_FONT = `italic ${CLIP_LABEL_FONT}`;

/** The same text for WebGPU, lighter because its rasterised labels look bolder than Canvas 2D text. */
export const WEBGPU_LABEL_FONT = `400 11px ${LABEL_FONT_STACK}`;
export const WEBGPU_GENERATING_LABEL_FONT = `italic ${WEBGPU_LABEL_FONT}`;

const ELLIPSIS = '\u2026';
const MAX_FITTED_LABELS = 1024;

const fittedLabels = new Map<string, string>();

type TextMeasurer = Pick<CanvasRenderingContext2D, 'font' | 'measureText'>;

function truncate(context: TextMeasurer, text: string, maxWidthCssPx: number): string {
    if (context.measureText(text).width <= maxWidthCssPx) {
        return text;
    }
    const characters = Array.from(text);
    let fits = 0;
    let overflows = characters.length;
    while (overflows - fits > 1) {
        const middle = Math.floor((fits + overflows) / 2);
        if (context.measureText(characters.slice(0, middle).join('') + ELLIPSIS).width <= maxWidthCssPx) {
            fits = middle;
        } else {
            overflows = middle;
        }
    }
    const fitted = characters.slice(0, fits).join('').trimEnd() + ELLIPSIS;
    return context.measureText(fitted).width <= maxWidthCssPx ? fitted : '';
}

/**
 * `text` as it fits `maxWidthCssPx` in the context's current font. Cached, because measuring is
 * too slow to repeat for every clip on every frame.
 */
export function fitClipLabel(context: TextMeasurer, text: string, maxWidthCssPx: number): string {
    const width = Math.floor(maxWidthCssPx);
    const key = `${context.font}\u0000${width}\u0000${text}`;
    const cached = fittedLabels.get(key);
    if (cached !== undefined) {
        return cached;
    }
    const fitted = truncate(context, text, width);
    if (fittedLabels.size >= MAX_FITTED_LABELS) {
        fittedLabels.clear();
    }
    fittedLabels.set(key, fitted);
    return fitted;
}

const fittedWidths = new Map<string, number>();

/** The width of an already fitted label in the context's current font, measured once. */
export function measureFittedLabel(context: TextMeasurer, text: string): number {
    const key = `${context.font}\u0000${text}`;
    let width = fittedWidths.get(key);
    if (width === undefined) {
        width = context.measureText(text).width;
        if (fittedWidths.size >= MAX_FITTED_LABELS) {
            fittedWidths.clear();
        }
        fittedWidths.set(key, width);
    }
    return width;
}

/** Horizontal gap between the clip's left edge and the first glyph, in CSS px. */
export const CLIP_LABEL_INSET_CSS_PX = 6;

/** Text baseline offset from the track's top edge, in CSS px. */
export const CLIP_LABEL_BASELINE_CSS_PX = 14;

/** Space above the baseline the tallest glyph can occupy, in CSS px. */
export const CLIP_LABEL_ASCENT_CSS_PX = 10;

/** Space below the baseline a descender can occupy, in CSS px. */
export const CLIP_LABEL_DESCENT_CSS_PX = 4;

/** Total vertical extent a rasterised label needs, in CSS px. */
export const CLIP_LABEL_BLOCK_HEIGHT_CSS_PX = CLIP_LABEL_ASCENT_CSS_PX + CLIP_LABEL_DESCENT_CSS_PX;

export type ClipLabelLayout = {
    /** False when the clip is too narrow to paint any glyphs. */
    visible: boolean;
    /** Left edge of the glyph run, in CSS px. */
    xCssPx: number;
    /** Text baseline, in CSS px. */
    baselineYCssPx: number;
    /** Top edge of the label's bounding block, in CSS px. */
    blockTopYCssPx: number;
    /** Width the name has to fit, in CSS px. Non-positive means invisible. */
    maxWidthCssPx: number;
};

export type ComputeClipLabelLayoutInput = {
    /** The clip's left edge in the timeline, in CSS px. */
    clipXCssPx: number;
    /** The clip's full drawn width, in CSS px. */
    clipWidthCssPx: number;
    /** The track row's top edge, in CSS px. */
    trackYCssPx: number;
};

/**
 * Place a clip's name label. Pure so both renderers — and their specs — can
 * agree on the geometry without a canvas or a GPU device.
 */
export function computeClipLabelLayout({
    clipXCssPx,
    clipWidthCssPx,
    trackYCssPx,
}: ComputeClipLabelLayoutInput): ClipLabelLayout {
    const maxWidthCssPx = clipWidthCssPx - CLIP_LABEL_INSET_CSS_PX * 2;
    return {
        visible: maxWidthCssPx > 0,
        xCssPx: clipXCssPx + CLIP_LABEL_INSET_CSS_PX,
        baselineYCssPx: trackYCssPx + CLIP_LABEL_BASELINE_CSS_PX,
        blockTopYCssPx: trackYCssPx + CLIP_LABEL_BASELINE_CSS_PX - CLIP_LABEL_ASCENT_CSS_PX,
        maxWidthCssPx,
    };
}
