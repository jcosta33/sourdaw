/**
 * Draws one second of the LFO's wave. From 50 cycles in that second on, a line could no longer be told from
 * a fill, so the wave's reach is drawn as a filled band.
 */
import { lfoValue } from '../../models/FermenterLfoWave';

/** The rate from which the band stands for the wave. */
export const LFO_BAND_FROM_HZ = 50;
/** The clear band above the wave for its name, below it for its length, and at its sides. */
const PLOT_TOP = 28;
const PLOT_FOOT = 20;
const PLOT_INSET = 12;
const LINE_WIDTH = 1.4;
const FILL_OPACITY = 0.3;
/** Samples of the wave for each CSS pixel. */
const SAMPLES_PER_PIXEL = 2;

export type LfoContext = Pick<
    CanvasRenderingContext2D,
    | 'setTransform'
    | 'clearRect'
    | 'beginPath'
    | 'moveTo'
    | 'lineTo'
    | 'stroke'
    | 'fillRect'
    | 'fillStyle'
    | 'strokeStyle'
    | 'globalAlpha'
    | 'lineWidth'
    | 'lineJoin'
>;

/** The shape and rate as the engine plays them. */
export type LfoScene = { shape: number; rate: number };

export type LfoFrame = {
    width: number;
    height: number;
    pixelRatio: number;
    accent: string;
    grid: string;
};

export function drawLfoWave(context: LfoContext, { shape, rate }: LfoScene, frame: LfoFrame): void {
    const { width, height, pixelRatio, accent, grid } = frame;
    const span = width - 2 * PLOT_INSET;
    const middle = (PLOT_TOP + height - PLOT_FOOT) / 2;
    const reach = (height - PLOT_FOOT - PLOT_TOP) / 2;

    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, width, height);

    context.strokeStyle = grid;
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(PLOT_INSET, middle);
    context.lineTo(PLOT_INSET + span, middle);
    context.stroke();

    if (rate >= LFO_BAND_FROM_HZ) {
        context.fillStyle = accent;
        context.globalAlpha = FILL_OPACITY;
        context.fillRect(PLOT_INSET, middle - reach, span, 2 * reach);
        context.globalAlpha = 1;
        return;
    }

    const samples = Math.max(1, Math.round(span * SAMPLES_PER_PIXEL));
    context.strokeStyle = accent;
    context.lineWidth = LINE_WIDTH;
    context.lineJoin = 'round';
    context.beginPath();
    for (let sample = 0; sample <= samples; sample++) {
        const seconds = sample / samples;
        const x = PLOT_INSET + seconds * span;
        const y = middle - lfoValue(shape, (rate * seconds) % 1) * reach;
        if (sample === 0) {
            context.moveTo(x, y);
        } else {
            context.lineTo(x, y);
        }
    }
    context.stroke();
}
