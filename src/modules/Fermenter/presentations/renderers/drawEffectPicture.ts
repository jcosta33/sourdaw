/**
 * Draws an effect's picture: a faint grid, the untouched signal as a reference, the effect's lines or pulses
 * over it, and a dot where a picture has a point to mark. All positions are shares of the plot, counted up
 * from its foot.
 */

/** The band left above the plot for one line of labels, and below it for the axis. */
const PLOT_TOP = 28;
const PLOT_FOOT = 20;
/** The clear space under the labels where they take a second line. */
const LABEL_GAP = 5;
const LINE_WIDTH = 1.4;
const PULSE_WIDTH = 3;
const DOT_RADIUS = 4;

export type PicturePoint = { x: number; y: number };

export type EffectPictureShapes = {
    grid: { across: readonly number[]; up: readonly number[] };
    reference: readonly PicturePoint[] | null;
    lines: readonly { points: readonly PicturePoint[]; quiet: boolean }[];
    pulses: readonly PicturePoint[];
    dot: PicturePoint | null;
};

export type EffectPictureColors = { stroke: string; quiet: string; reference: string; grid: string };

export type EffectPlot = { top: number; bottom: number };

export type EffectPictureContext = Pick<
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
    | 'arc'
    | 'fill'
    | 'stroke'
    | 'fillStyle'
    | 'strokeStyle'
    | 'lineWidth'
    | 'lineJoin'
>;

export type EffectDrawing = {
    /** The picture's size in CSS pixels. */
    width: number;
    height: number;
    pixelRatio: number;
    plot: EffectPlot;
    shapes: EffectPictureShapes;
    colors: EffectPictureColors;
};

/** The band the picture is drawn in, below labels that end `headerFoot` pixels down. */
export function effectPlot(height: number, headerFoot: number): EffectPlot {
    return { top: Math.max(PLOT_TOP, headerFoot + LABEL_GAP), bottom: height - PLOT_FOOT };
}

function placed(point: PicturePoint, { width, plot }: EffectDrawing): PicturePoint {
    return { x: point.x * width, y: plot.bottom - point.y * (plot.bottom - plot.top) };
}

function trace(context: EffectPictureContext, points: readonly PicturePoint[], drawing: EffectDrawing): void {
    for (const [index, point] of points.entries()) {
        const { x, y } = placed(point, drawing);
        if (index === 0) {
            context.moveTo(x, y);
        } else {
            context.lineTo(x, y);
        }
    }
}

function strokeLine(
    context: EffectPictureContext,
    points: readonly PicturePoint[],
    color: string,
    drawing: EffectDrawing
): void {
    context.beginPath();
    trace(context, points, drawing);
    context.strokeStyle = color;
    context.lineWidth = LINE_WIDTH;
    context.lineJoin = 'round';
    context.stroke();
}

function drawGrid(context: EffectPictureContext, drawing: EffectDrawing): void {
    const { grid } = drawing.shapes;

    context.beginPath();
    for (const x of grid.across) {
        trace(context, [{ x, y: 0 }, { x, y: 1 }], drawing);
    }
    for (const y of grid.up) {
        trace(context, [{ x: 0, y }, { x: 1, y }], drawing);
    }
    context.strokeStyle = drawing.colors.grid;
    context.lineWidth = 1;
    context.stroke();
}

/** A pulse at either edge stays whole on the picture. */
function drawPulses(context: EffectPictureContext, drawing: EffectDrawing): void {
    const { width, plot, shapes, colors } = drawing;

    context.beginPath();
    for (const pulse of shapes.pulses) {
        const { x, y } = placed(pulse, drawing);
        const kept = Math.min(width - PULSE_WIDTH / 2, Math.max(PULSE_WIDTH / 2, x));
        context.moveTo(kept, plot.bottom);
        context.lineTo(kept, y);
    }
    context.strokeStyle = colors.stroke;
    context.lineWidth = PULSE_WIDTH;
    context.stroke();
}

export function drawEffectPicture(context: EffectPictureContext, drawing: EffectDrawing): void {
    const { width, height, pixelRatio, plot, shapes, colors } = drawing;

    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, width, height);
    drawGrid(context, drawing);

    // A value beyond the range leaves the picture, rather than running flat along its edge.
    context.save();
    context.beginPath();
    context.rect(0, plot.top, width, plot.bottom - plot.top);
    context.clip();
    if (shapes.reference) {
        strokeLine(context, shapes.reference, colors.reference, drawing);
    }
    for (const line of shapes.lines) {
        strokeLine(context, line.points, line.quiet ? colors.quiet : colors.stroke, drawing);
    }
    drawPulses(context, drawing);
    context.restore();

    if (shapes.dot) {
        const { x, y } = placed(shapes.dot, drawing);
        context.beginPath();
        context.arc(x, y, DOT_RADIUS, 0, Math.PI * 2);
        context.fillStyle = colors.stroke;
        context.fill();
    }
}
