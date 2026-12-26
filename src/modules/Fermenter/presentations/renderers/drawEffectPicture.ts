/**
 * Draws an effect's picture: a faint grid, the untouched signal or the second side as a reference line, the
 * effect's line or pulses over it, a dot where a picture has a point to mark, and a dot for each handle. A quiet
 * picture draws the effect's own line, pulses and dots in the reference colour, and dashes a second side's line,
 * which the colours then no longer tell apart. All positions are shares of the plot, counted up from its foot.
 */

/** The band left above the plot for one line of labels, and below it for the axis. */
export const PLOT_TOP = 28;
export const PLOT_FOOT = 20;
/** The clear space under the labels where they take a second line. */
const LABEL_GAP = 5;
const LINE_WIDTH = 1.4;
const PULSE_WIDTH = 3;
const DOT_RADIUS = 4;
const SECOND_SIDE_DASH: readonly number[] = [4, 3];

export type PicturePoint = { x: number; y: number };

/** A point of the picture that can be dragged, named beside its dot. */
export type PictureHandle = PicturePoint & { name: string };

export type EffectPictureShapes = {
    grid: { across: readonly number[]; up: readonly number[] };
    lines: readonly { points: readonly PicturePoint[]; reference: boolean; secondSide?: boolean }[];
    pulses: readonly PicturePoint[];
    dot: PicturePoint | null;
    handles?: readonly PictureHandle[];
    /** The effect is out of the sound, and its shape is what turning it on would do. */
    quiet: boolean;
};

export type EffectPlot = { top: number; bottom: number };

export type EffectFrame = {
    /** The picture's size in CSS pixels. */
    width: number;
    height: number;
    pixelRatio: number;
    accent: string;
    reference: string;
    grid: string;
    headerFoot?: number;
    /** The bands kept clear above and below a picture that has no words. */
    margins?: { top: number; foot: number };
};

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
    | 'setLineDash'
>;

/** The band the picture is drawn in, below labels that end `headerFoot` pixels down. */
export function effectPlot(height: number, headerFoot: number): EffectPlot {
    return { top: Math.max(PLOT_TOP, headerFoot + LABEL_GAP), bottom: height - PLOT_FOOT };
}

type Surface = { width: number; plot: EffectPlot };

function placed(point: PicturePoint, { width, plot }: Surface): PicturePoint {
    return { x: point.x * width, y: plot.bottom - point.y * (plot.bottom - plot.top) };
}

/** Where a handle's dot stands, in pixels. At either edge it stays whole on the picture. */
export function handlePlace(handle: PicturePoint, width: number, plot: EffectPlot): PicturePoint {
    const { x, y } = placed(handle, { width, plot });
    return { x: Math.min(width - DOT_RADIUS, Math.max(DOT_RADIUS, x)), y };
}

function drawDot(context: EffectPictureContext, { x, y }: PicturePoint, color: string): void {
    context.beginPath();
    context.arc(x, y, DOT_RADIUS, 0, Math.PI * 2);
    context.fillStyle = color;
    context.fill();
}

function trace(context: EffectPictureContext, points: readonly PicturePoint[], surface: Surface): void {
    for (const [index, point] of points.entries()) {
        const { x, y } = placed(point, surface);
        if (index === 0) {
            context.moveTo(x, y);
        } else {
            context.lineTo(x, y);
        }
    }
}

function drawGrid(
    context: EffectPictureContext,
    grid: EffectPictureShapes['grid'],
    color: string,
    surface: Surface
): void {
    context.beginPath();
    for (const x of grid.across) {
        trace(
            context,
            [
                { x, y: 0 },
                { x, y: 1 },
            ],
            surface
        );
    }
    for (const y of grid.up) {
        trace(
            context,
            [
                { x: 0, y },
                { x: 1, y },
            ],
            surface
        );
    }
    context.strokeStyle = color;
    context.lineWidth = 1;
    context.stroke();
}

function drawLines(
    context: EffectPictureContext,
    lines: EffectPictureShapes['lines'],
    { colors, quiet }: { colors: { effect: string; reference: string }; quiet: boolean },
    surface: Surface
): void {
    for (const line of lines) {
        context.setLineDash(quiet && line.secondSide ? [...SECOND_SIDE_DASH] : []);
        context.beginPath();
        trace(context, line.points, surface);
        context.strokeStyle = line.reference ? colors.reference : colors.effect;
        context.lineWidth = LINE_WIDTH;
        context.lineJoin = 'round';
        context.stroke();
    }
}

/** A pulse at either edge stays whole on the picture. */
function drawPulses(
    context: EffectPictureContext,
    pulses: readonly PicturePoint[],
    color: string,
    surface: Surface
): void {
    context.beginPath();
    for (const pulse of pulses) {
        const { x, y } = placed(pulse, surface);
        const kept = Math.min(surface.width - PULSE_WIDTH / 2, Math.max(PULSE_WIDTH / 2, x));
        context.moveTo(kept, surface.plot.bottom);
        context.lineTo(kept, y);
    }
    context.strokeStyle = color;
    context.lineWidth = PULSE_WIDTH;
    context.stroke();
}

export function drawEffectPicture(
    context: EffectPictureContext,
    shapes: EffectPictureShapes,
    frame: EffectFrame
): void {
    const { width, height, pixelRatio, margins } = frame;
    let plot;
    if (margins) {
        plot = { top: margins.top, bottom: height - margins.foot };
    } else {
        plot = effectPlot(height, frame.headerFoot ?? 0);
    }
    const surface = { width, plot };

    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, width, height);
    drawGrid(context, shapes.grid, frame.grid, surface);

    // A value beyond the range leaves the picture, rather than running flat along its edge.
    context.save();
    context.beginPath();
    context.rect(0, plot.top, width, plot.bottom - plot.top);
    context.clip();
    const effectColor = shapes.quiet ? frame.reference : frame.accent;
    const colors = { effect: effectColor, reference: frame.reference };
    drawLines(context, shapes.lines, { colors, quiet: shapes.quiet }, surface);
    context.setLineDash([]);
    drawPulses(context, shapes.pulses, effectColor, surface);
    context.restore();

    if (shapes.dot) {
        drawDot(context, handlePlace(shapes.dot, width, plot), effectColor);
    }
    for (const handle of shapes.handles ?? []) {
        drawDot(context, handlePlace(handle, width, plot), effectColor);
    }
}
