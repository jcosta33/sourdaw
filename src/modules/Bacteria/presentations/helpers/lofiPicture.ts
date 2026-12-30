import { LOFI_OFF_BELOW, MAX_BIT_DEPTH, MAX_RATE_DIVIDER } from './bacteriaEngineConstants';
import { clampTo, type PictureInput, type PictureShape } from './picturePath';

/** One turn of a 500 Hz tone at the picture's sample rate. */
const TONE_SAMPLES = 96;

/** The tone held and rounded as Lo-Fi plays it. The codec stage is not drawn. */
export const drawLofi = ({ band, width, height }: PictureInput): PictureShape[] => {
    const amount = clampTo(band.lofiAmount, 0, 100);
    const isOn = amount >= LOFI_OFF_BELOW || band.codecArtifact >= LOFI_OFF_BELOW;
    const depth = clampTo(Math.floor(band.bitDepth), 1, MAX_BIT_DEPTH);
    const divider = clampTo(Math.floor(band.sampleRateReduce), 1, MAX_RATE_DIVIDER);
    const hold = isOn ? divider : 1;
    const levels = 2 ** (MAX_BIT_DEPTH - (amount / 100) * (MAX_BIT_DEPTH - depth));

    const starts = Array.from({ length: Math.ceil(TONE_SAMPLES / hold) }, (_, index) => index * hold);
    const values = starts.map((start) => {
        const sample = Math.sin((2 * Math.PI * start) / TONE_SAMPLES);
        if (!isOn) {
            return sample;
        }
        return Math.round(sample * levels) / levels;
    });
    // Rounding to a fraction of a bit can reach past full scale.
    const peak = Math.max(1, ...values.map((value) => Math.abs(value)));
    const middle = height / 2;

    const steps = values.map((value, index) => {
        const y = (middle - (value / peak) * middle * 0.94).toFixed(1);
        const end = (Math.min(TONE_SAMPLES, (index + 1) * hold) * width) / TONE_SAMPLES;
        const move = index === 0 ? `M0 ${y}` : `V${y}`;
        return `${move}H${end.toFixed(1)}`;
    });
    return [{ role: 'line', d: steps.join('') }];
};
