/**
 * Draws the filter picture: a grid, the response as a line with a quiet fill below it, and a dot at the cutoff.
 * Frequency runs logarithmically across the whole width.
 */

export const FILTER_AXIS_MIN_HZ = 20;
export const FILTER_AXIS_MAX_HZ = 20_000;
/** The picture reaches this far above and below 0 dB. */
const DB_RANGE = 30;
const GRID_FREQUENCIES = [100, 1000, 10_000];
const GRID_LEVELS = [15, 0, -15];
const LINE_WIDTH = 1.4;
const DOT_RADIUS = 4;
const FILL_OPACITY = 0.12;

export type FilterPictureContext = Pick<
    CanvasRenderingContext2D,
    | 'setTransform'
    | 'clearRect'
    | 'save'
    | 'restore'
    | 'beginPath'
    | 'rect'
    | 'clip'
    | 'moveTo'
    | 'lineTo'
    | 'closePath'
    | 'arc'
    | 'fill'
    | 'stroke'
    | 'fillStyle'
    | 'strokeStyle'
    | 'globalAlpha'
    | 'lineWidth'
    | 'lineJoin'
>;

export type FilterPicture = {
    /** The picture's size in CSS pixels. */
    width: number;
    height: number;
    pixelRatio: number;
    /** The band the levels are drawn in, from +30 dB at its top to -30 dB at its foot. */
    plot: { top: number; bottom: number };
    /** Levels in dB, evenly spaced from the left edge to the right, or null where there is no curve. */
    levels: Float32Array | null;
    /** The cutoff as a share of the width, and the level the dot stands at, or null for no dot. */
    dot: { share: number; level: number } | null;
    stroke: string;
    grid: string;
    fill: boolean;
};

/** Where a frequency stands across the picture, from 0 at its left edge to 1 at its right. */
export function filterAxisShare(frequency: number): number {
    return Math.log(frequency / FILTER_AXIS_MIN_HZ) / Math.log(FILTER_AXIS_MAX_HZ / FILTER_AXIS_MIN_HZ);
}

export function filterAxisFrequency(share: number): number {
    return FILTER_AXIS_MIN_HZ * (FILTER_AXIS_MAX_HZ / FILTER_AXIS_MIN_HZ) ** share;
}

function levelY(level: number, plot: FilterPicture['plot']): number {
    return plot.top + ((DB_RANGE - level) / (2 * DB_RANGE)) * (plot.bottom - plot.top);
}

function drawGrid(context: FilterPictureContext, picture: FilterPicture): void {
    const { width, plot, grid } = picture;

    context.strokeStyle = grid;
    context.lineWidth = 1;
    context.beginPath();
    for (const frequency of GRID_FREQUENCIES) {
        const x = filterAxisShare(frequency) * width;
        context.moveTo(x, plot.top);
        context.lineTo(x, plot.bottom);
    }
    for (const level of GRID_LEVELS) {
        const y = levelY(level, plot);
        context.moveTo(0, y);
        context.lineTo(width, y);
    }
    context.stroke();
}

function traceCurve(context: FilterPictureContext, levels: Float32Array, picture: FilterPicture): void {
    const { width, plot } = picture;
    const last = levels.length - 1;

    for (const [index, level] of levels.entries()) {
        const x = (index / last) * width;
        const y = levelY(level, plot);
        if (index === 0) {
            context.moveTo(x, y);
        } else {
            context.lineTo(x, y);
        }
    }
}

function drawCurve(context: FilterPictureContext, levels: Float32Array, picture: FilterPicture): void {
    const { width, plot, stroke } = picture;

    // A level beyond the range leaves the picture, rather than running flat along its edge.
    context.save();
    context.beginPath();
    context.rect(0, plot.top, width, plot.bottom - plot.top);
    context.clip();

    if (picture.fill) {
        context.beginPath();
        traceCurve(context, levels, picture);
        context.lineTo(width, plot.bottom);
        context.lineTo(0, plot.bottom);
        context.closePath();
        context.fillStyle = stroke;
        context.globalAlpha = FILL_OPACITY;
        context.fill();
        context.globalAlpha = 1;
    }

    context.beginPath();
    traceCurve(context, levels, picture);
    context.strokeStyle = stroke;
    context.lineWidth = LINE_WIDTH;
    context.lineJoin = 'round';
    context.stroke();
    context.restore();
}

export function drawFilterCurve(context: FilterPictureContext, picture: FilterPicture): void {
    const { width, height, pixelRatio, plot, levels, dot, stroke } = picture;

    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, width, height);
    drawGrid(context, picture);
    if (levels) {
        drawCurve(context, levels, picture);
    }

    if (!dot) {
        return;
    }
    // The dot stays on the picture where the level at the cutoff does not.
    const dotY = Math.min(plot.bottom, Math.max(plot.top, levelY(dot.level, plot)));
    context.beginPath();
    context.arc(dot.share * width, dotY, DOT_RADIUS, 0, Math.PI * 2);
    context.fillStyle = stroke;
    context.fill();
}
