/**
 * Clip name label typography, fitting and placement.
 *
 * Both timeline backends draw the clip name from these values so a user switching renderers reads
 * the same thing in the same place. A name too long for its clip ends in an ellipsis; a clip
 * narrower than its two insets draws nothing. The label is placed relative to the clip's own left
 * edge, so it scrolls out of view with the clip rather than staying pinned to the viewport.
 */

import { canvasFont } from '#/utils/UI/canvasFont';

/**
 * Font of the clip name and of the lane, folder and take text, in Canvas 2D shorthand. Read when
 * drawing, not when this module loads, so it follows the stylesheet's family.
 */
export function getClipLabelFont(): string {
    return canvasFont({ family: 'sans', sizePx: 11 });
}

/** Font of the label on a clip still being generated, italic to set it apart from a clip's name. */
export function getGeneratingLabelFont(): string {
    return canvasFont({ family: 'sans', sizePx: 11, italic: true });
}

const ELLIPSIS = '\u2026';
const RIGHT_TO_LEFT_MARK = '\u200F';
const RIGHT_TO_LEFT_LETTER =
    /[\p{Script=Adlam}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Nko}\p{Script=Syriac}\p{Script=Thaana}]/u;
const FIRST_LETTER = /\p{L}/u;
const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
/** How far under a whole pixel a width may fall, from arithmetic on beats, and still count as it. */
const WIDTH_NOISE_CSS_PX = 1e-6;
const MAX_FITTED_LABELS = 1024;

const fittedLabels = new Map<string, string>();

type TextMeasurer = Pick<CanvasRenderingContext2D, 'font' | 'measureText'>;

/** The whole CSS px a name is cut to. */
export function wholeLabelWidth(maxWidthCssPx: number): number {
    return Math.floor(maxWidthCssPx + WIDTH_NOISE_CSS_PX);
}

/** The ellipsis as it closes `text`: a right-to-left name takes its own at its left. */
function ellipsisFor(text: string): string {
    const first = FIRST_LETTER.exec(text)?.[0];
    return first !== undefined && RIGHT_TO_LEFT_LETTER.test(first) ? ELLIPSIS + RIGHT_TO_LEFT_MARK : ELLIPSIS;
}

function truncate(context: TextMeasurer, text: string, maxWidthCssPx: number): string {
    if (context.measureText(text).width <= maxWidthCssPx) {
        return text;
    }
    const characters = Array.from(graphemes.segment(text), ({ segment }) => segment);
    const ellipsis = ellipsisFor(text);
    let fits = 0;
    let overflows = characters.length;
    while (overflows - fits > 1) {
        const middle = Math.floor((fits + overflows) / 2);
        if (context.measureText(characters.slice(0, middle).join('') + ellipsis).width <= maxWidthCssPx) {
            fits = middle;
        } else {
            overflows = middle;
        }
    }
    const head = characters.slice(0, fits).join('').trimEnd();
    // A lone ellipsis, or one after a mark such as the linked-clip sign, names nothing.
    if (head === '' || (LETTER_OR_NUMBER.test(text) && !LETTER_OR_NUMBER.test(head))) {
        return '';
    }
    return head + ellipsis;
}

/**
 * `text` as it fits `maxWidthCssPx` in the context's current font. Cached, because measuring is
 * too slow to repeat for every clip on every frame.
 */
export function fitClipLabel(context: TextMeasurer, text: string, maxWidthCssPx: number): string {
    const width = wholeLabelWidth(maxWidthCssPx);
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

/** Forgets every fitted name and width: a font that loads keeps the shorthand they are stored under. */
export function clearFittedLabels(): void {
    fittedLabels.clear();
    fittedWidths.clear();
}

/** Horizontal gap between the clip's left edge and the first glyph, in CSS px. */
export const CLIP_LABEL_INSET_CSS_PX = 6;
/** The least gap between the last glyph and the clip's right edge, in CSS px. */
const CLIP_LABEL_END_INSET_CSS_PX = 4;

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
    const maxWidthCssPx = clipWidthCssPx - CLIP_LABEL_INSET_CSS_PX - CLIP_LABEL_END_INSET_CSS_PX;
    return {
        visible: maxWidthCssPx > 0,
        xCssPx: clipXCssPx + CLIP_LABEL_INSET_CSS_PX,
        baselineYCssPx: trackYCssPx + CLIP_LABEL_BASELINE_CSS_PX,
        blockTopYCssPx: trackYCssPx + CLIP_LABEL_BASELINE_CSS_PX - CLIP_LABEL_ASCENT_CSS_PX,
        maxWidthCssPx,
    };
}
