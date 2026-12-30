/**
 * Draws the waveform picture: a line at zero, and a stretch of output across the whole width, full scale at the
 * top and bottom.
 */

const LINE_WIDTH = 1.4;
/** Room for half the line where a sample stands at full scale. */
const INSET = 2;

export type WaveformPictureContext = Pick<
    CanvasRenderingContext2D,
    | 'setTransform'
    | 'clearRect'
    | 'beginPath'
    | 'moveTo'
    | 'lineTo'
    | 'stroke'
    | 'strokeStyle'
    | 'lineWidth'
    | 'lineJoin'
>;

export type WaveformPicture = {
    /** The picture's size in CSS pixels. */
    width: number;
    height: number;
    pixelRatio: number;
    /** The samples shown, or null without sound. */
    samples: Float32Array | null;
    stroke: string;
    zero: string;
};

function traceSamples(context: WaveformPictureContext, samples: Float32Array, picture: WaveformPicture): void {
    const { width, height } = picture;
    const last = samples.length - 1;

    for (const [index, sample] of samples.entries()) {
        const x = (index / last) * width;
        const y = INSET + ((1 - Math.min(1, Math.max(-1, sample))) / 2) * (height - 2 * INSET);
        if (index === 0) {
            context.moveTo(x, y);
        } else {
            context.lineTo(x, y);
        }
    }
}

export function drawWaveform(context: WaveformPictureContext, picture: WaveformPicture): void {
    const { width, height, pixelRatio, samples, stroke, zero } = picture;

    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, width, height);

    context.strokeStyle = zero;
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(0, height / 2);
    context.lineTo(width, height / 2);
    context.stroke();

    if (!samples) {
        return;
    }

    context.beginPath();
    traceSamples(context, samples, picture);
    context.strokeStyle = stroke;
    context.lineWidth = LINE_WIDTH;
    context.lineJoin = 'round';
    context.stroke();
}
