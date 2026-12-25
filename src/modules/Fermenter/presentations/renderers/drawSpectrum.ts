/**
 * Draws the spectrum picture: a grid at the marked levels and frequencies, and the levels of the output
 * as a line with a quiet fill below it. Frequency runs logarithmically, level linearly in dB.
 */
import { type SpectrumAxis, spectrumAxisShare, SPECTRUM_FLOOR_DB } from '../../models/FermenterSpectrum';

export const SPECTRUM_LEVEL_MARKS = [0, -30, -60] as const;
export const SPECTRUM_FREQUENCY_MARKS = [
    ['100 Hz', 100],
    ['1 kHz', 1000],
    ['10 kHz', 10_000],
] as const;

/** The room around the plot: above for half of the top mark, at the left for the levels, below for the frequencies. */
export const SPECTRUM_PLOT = { top: 12, left: 46, foot: 22 } as const;

const LINE_WIDTH = 1.4;
const FILL_OPACITY = 0.12;

export type SpectrumPictureContext = Pick<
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
    | 'fill'
    | 'stroke'
    | 'fillStyle'
    | 'strokeStyle'
    | 'globalAlpha'
    | 'lineWidth'
    | 'lineJoin'
>;

export type SpectrumPicture = {
    /** The picture's size in CSS pixels. */
    width: number;
    height: number;
    pixelRatio: number;
    /** One level in dB per frequency step from 0 Hz up to half the sample rate, or null without sound. */
    levels: Float32Array | null;
    sampleRate: number;
    axis: SpectrumAxis;
    stroke: string;
    grid: string;
    fill: boolean;
};

function frequencyX(frequency: number, { width, axis }: SpectrumPicture): number {
    return SPECTRUM_PLOT.left + spectrumAxisShare(frequency, axis) * (width - SPECTRUM_PLOT.left);
}

/** A level beyond the scale stays on its edge. */
function levelY(level: number, { height }: SpectrumPicture): number {
    const share = Math.min(1, Math.max(0, level / SPECTRUM_FLOOR_DB));
    return SPECTRUM_PLOT.top + share * (height - SPECTRUM_PLOT.foot - SPECTRUM_PLOT.top);
}

function drawGrid(context: SpectrumPictureContext, picture: SpectrumPicture): void {
    const { width, height, axis, grid } = picture;

    context.strokeStyle = grid;
    context.lineWidth = 1;
    context.beginPath();
    for (const [, frequency] of SPECTRUM_FREQUENCY_MARKS) {
        if (frequency < axis.lowestHz || frequency > axis.highestHz) {
            continue;
        }
        const x = frequencyX(frequency, picture);
        context.moveTo(x, SPECTRUM_PLOT.top);
        context.lineTo(x, height - SPECTRUM_PLOT.foot);
    }
    for (const level of SPECTRUM_LEVEL_MARKS) {
        const y = levelY(level, picture);
        context.moveTo(SPECTRUM_PLOT.left, y);
        context.lineTo(width, y);
    }
    context.stroke();
}

type Peak = { x: number; level: number };

/**
 * The loudest step in each pixel column, so that no peak is lost where many steps share one. The step at 0 Hz
 * has no place on a logarithmic axis.
 */
function columnPeaks(levels: Float32Array, picture: SpectrumPicture): Peak[] {
    const stepHz = picture.sampleRate / (levels.length * 2);
    const peaks: Peak[] = [];

    for (let step = 1; step < levels.length; step++) {
        const x = frequencyX(step * stepHz, picture);
        const level = levels[step]!;
        const last = peaks.at(-1);
        if (!last || Math.floor(x) !== Math.floor(last.x)) {
            peaks.push({ x, level });
        } else if (level > last.level) {
            peaks[peaks.length - 1] = { x, level };
        }
    }
    return peaks;
}

function traceLevels(context: SpectrumPictureContext, peaks: readonly Peak[], picture: SpectrumPicture): void {
    for (const [index, { x, level }] of peaks.entries()) {
        const y = levelY(level, picture);
        if (index === 0) {
            context.moveTo(x, y);
        } else {
            context.lineTo(x, y);
        }
    }
}

function drawLevels(context: SpectrumPictureContext, levels: Float32Array, picture: SpectrumPicture): void {
    const { width, height, stroke } = picture;
    const bottom = height - SPECTRUM_PLOT.foot;

    const peaks = columnPeaks(levels, picture);

    // Steps outside the axis are cut off at the plot's sides.
    context.save();
    context.beginPath();
    context.rect(SPECTRUM_PLOT.left, 0, width - SPECTRUM_PLOT.left, bottom);
    context.clip();

    if (picture.fill) {
        context.beginPath();
        traceLevels(context, peaks, picture);
        context.lineTo(width, bottom);
        context.lineTo(SPECTRUM_PLOT.left, bottom);
        context.closePath();
        context.fillStyle = stroke;
        context.globalAlpha = FILL_OPACITY;
        context.fill();
        context.globalAlpha = 1;
    }

    context.beginPath();
    traceLevels(context, peaks, picture);
    context.strokeStyle = stroke;
    context.lineWidth = LINE_WIDTH;
    context.lineJoin = 'round';
    context.stroke();
    context.restore();
}

export function drawSpectrum(context: SpectrumPictureContext, picture: SpectrumPicture): void {
    const { width, height, pixelRatio, levels } = picture;

    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, width, height);
    drawGrid(context, picture);
    if (levels) {
        drawLevels(context, levels, picture);
    }
}
