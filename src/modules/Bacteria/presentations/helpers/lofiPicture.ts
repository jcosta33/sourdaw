import { LOFI_OFF_BELOW, MAX_BIT_DEPTH, MAX_RATE_DIVIDER } from './bacteriaEngineConstants';
import { clampTo, linePath, type PictureInput, type PictureShape } from './picturePath';

/** One turn of a 500 Hz tone at the picture's sample rate. */
const TONE_SAMPLES = 96;

/** The tone rounded and held as Lo-Fi plays it. The codec stage is not drawn. */
export const drawLofi = ({ band, width, height }: PictureInput): PictureShape[] => {
    const amount = clampTo(band.lofiAmount, 0, 100);
    const isOn = amount >= LOFI_OFF_BELOW || band.codecArtifact >= LOFI_OFF_BELOW;
    const depth = clampTo(Math.floor(band.bitDepth), 1, MAX_BIT_DEPTH);
    const divider = clampTo(Math.floor(band.sampleRateReduce), 1, MAX_RATE_DIVIDER);
    const hold = isOn ? divider : 1;
    const levels = 2 ** (MAX_BIT_DEPTH - (amount / 100) * (MAX_BIT_DEPTH - depth));

    // A run of held samples is one step. Unheld samples are joined, up to the one that closes the turn.
    const isHeld = hold > 1;
    const sampleCount = isHeld ? Math.ceil(TONE_SAMPLES / hold) : TONE_SAMPLES + 1;
    // The engine's holds start at no fixed point of the tone, so each takes the value at the middle of
    // the part drawn, which the end of the turn can cut short.
    const readAt = (index: number): number => {
        const start = index * hold;
        if (!isHeld) {
            return start;
        }
        return (start + Math.min(TONE_SAMPLES, start + hold)) / 2;
    };
    const values = Array.from({ length: sampleCount }, (_, index) => {
        const sample = Math.sin((2 * Math.PI * readAt(index)) / TONE_SAMPLES);
        if (!isOn) {
            return sample;
        }
        return Math.round(sample * levels) / levels;
    });
    // Rounding to a fraction of a bit can reach past full scale.
    const peak = Math.max(1, ...values.map((value) => Math.abs(value)));
    const middle = height / 2;
    const yOf = (value: number): number => middle - (value / peak) * middle * 0.94;
    const xOf = (sample: number): number => (Math.min(TONE_SAMPLES, sample) * width) / TONE_SAMPLES;

    if (!isHeld) {
        const points = values.map((value, index) => ({ x: xOf(index), y: yOf(value) }));
        return [{ role: 'line', d: linePath(points) }];
    }

    const steps = values.map((value, index) => {
        const y = yOf(value).toFixed(1);
        const move = index === 0 ? `M0 ${y}` : `V${y}`;
        return `${move}H${xOf((index + 1) * hold).toFixed(1)}`;
    });
    return [{ role: 'line', d: steps.join('') }];
};
