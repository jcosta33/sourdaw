/**
 * Draws the oscillator picture: lines one behind the other, back to front, each hiding what lies behind it.
 * The lines are laid out on a 760 by 220 field that is stretched to the picture's size, and keep their own
 * width however the field is stretched. A picture lower than the field shows fewer and lower lines.
 */

import { waveLinesLayout } from '../../models/FermenterWaveLines';

const FIELD_WIDTH = 760;
const FIELD_HEIGHT = 220;
const BACK_BASELINE = 66;
const FRONT_BASELINE = 164;
/** A full-height front line's rise and fall. */
const FRONT_HEIGHT = 54;
/**
 * The space a full front line leaves under it in the drawing, two of the field's units on a 262px picture. A
 * low picture keeps it in pixels, where the field's units would shrink it into the clipped edge.
 */
const BOTTOM_MARGIN_PX = (2 * 262) / FIELD_HEIGHT;
const LINE_WIDTH = 1.4;
/** The share of a line, at each end, over which it fades in from its baseline. */
const FADE_SHARE = 1 / 14;

export type OscillatorPictureContext = Pick<
    CanvasRenderingContext2D,
    | 'setTransform'
    | 'clearRect'
    | 'beginPath'
    | 'moveTo'
    | 'lineTo'
    | 'closePath'
    | 'fill'
    | 'stroke'
    | 'fillStyle'
    | 'strokeStyle'
    | 'globalAlpha'
    | 'lineWidth'
    | 'lineJoin'
>;

export type OscillatorPicture = {
    /** The picture's size in CSS pixels. */
    width: number;
    height: number;
    pixelRatio: number;
    /** Back line first. Each holds its samples from -1 to 1. */
    lines: readonly Float32Array[];
    ground: string;
    stroke: string;
    /** Whether lines further back are fainter. */
    fade: boolean;
};

type Point = { x: number; y: number };

/** Where the front line stands, in the field's units, on a picture that many pixels high. */
function frontBaseline(height: number, heightShare: number): number {
    if (heightShare === 1) {
        return FRONT_BASELINE;
    }
    return FIELD_HEIGHT - (BOTTOM_MARGIN_PX * FIELD_HEIGHT) / height - FRONT_HEIGHT * heightShare;
}

/** `count` of the lines, evenly apart, the back and front ones always among them. */
function evenlyPicked(lines: readonly Float32Array[], count: number): readonly Float32Array[] {
    if (lines.length <= count) {
        return lines;
    }
    const places = new Set(
        Array.from({ length: count }, (_, place) => Math.round((place * (lines.length - 1)) / (count - 1)))
    );
    return lines.filter((_, index) => places.has(index));
}

type LinePlace = {
    /** 0 at the back and 1 at the front. */
    depth: number;
    front: number;
    heightShare: number;
};

/** Where one line's samples stand. */
function linePoints(samples: Float32Array, { depth, front, heightShare }: LinePlace, scale: Point): Point[] {
    const start = 118 - 88 * depth;
    const end = 642 + 88 * depth;
    const baseline = BACK_BASELINE + (front - BACK_BASELINE) * depth;
    // Nine tenths of the drawn heights 28 to 60, so that a full front line ends at 218, inside the field.
    const height = (25.2 + 28.8 * depth) * heightShare;
    const last = samples.length - 1;

    return Array.from(samples, (sample, index) => {
        const along = index / last;
        const fadeIn = Math.min(1, along / FADE_SHARE, (1 - along) / FADE_SHARE);

        return { x: (start + (end - start) * along) * scale.x, y: (baseline - sample * height * fadeIn) * scale.y };
    });
}

function tracePath(context: OscillatorPictureContext, points: readonly Point[]): void {
    context.beginPath();
    for (const [index, point] of points.entries()) {
        if (index === 0) {
            context.moveTo(point.x, point.y);
        } else {
            context.lineTo(point.x, point.y);
        }
    }
}

export function drawOscillatorLines(context: OscillatorPictureContext, picture: OscillatorPicture): void {
    const { width, height, pixelRatio, lines, ground, stroke, fade } = picture;
    const scale = { x: width / FIELD_WIDTH, y: height / FIELD_HEIGHT };

    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, width, height);
    context.fillStyle = ground;
    context.strokeStyle = stroke;
    context.lineWidth = LINE_WIDTH;
    context.lineJoin = 'round';

    const { count, heightShare } = waveLinesLayout(height);
    const shown = evenlyPicked(lines, count);
    const front = frontBaseline(height, heightShare);

    for (const [index, samples] of shown.entries()) {
        const depth = shown.length > 1 ? index / (shown.length - 1) : 1;
        const points = linePoints(samples, { depth, front, heightShare }, scale);
        const first = points[0];
        const final = points.at(-1);
        if (!first || !final) {
            continue;
        }

        // The ground from the line down to the bottom edge hides the lines behind this one.
        context.globalAlpha = 1;
        tracePath(context, points);
        context.lineTo(final.x, height);
        context.lineTo(first.x, height);
        context.closePath();
        context.fill();

        context.globalAlpha = fade ? 0.16 + depth ** 1.6 * 0.84 : 1;
        tracePath(context, points);
        context.stroke();
    }

    context.globalAlpha = 1;
}
