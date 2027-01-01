import { crustEnvelope, type CrustEnvelopeSettings, crustNextAverage, crustNextGain } from './crustEnvelope';

const SAMPLE_RATE = 48_000;
/** Half a second, read every 2.5 ms: 200 points. */
const CURVE_SAMPLES = 24_000;
const SAMPLES_PER_POINT = 120;
/** A 100 ms hit, 6 dB over the ceiling. */
const HIT_FIRST_SAMPLE = 1_920;
const HIT_END_SAMPLE = 6_720;
const HIT_TARGET_GAIN = 10 ** (-6 / 20);

/** The limiter's gain in dB over time as it takes one short hit over the ceiling and lets go. */
export function crustReleaseCurve(settings: CrustEnvelopeSettings): number[] {
    const envelope = crustEnvelope(settings, SAMPLE_RATE);
    // The look-ahead lets the gain start falling before the hit comes out.
    const firstLimitedSample = HIT_FIRST_SAMPLE - envelope.rampBudget;

    const curve: number[] = [];
    let gain = 1;
    let average = 1;

    for (let sample = 0; sample < CURVE_SAMPLES; sample += 1) {
        const isLimited = sample >= firstLimitedSample && sample < HIT_END_SAMPLE;
        gain = crustNextGain(envelope, gain, average, isLimited ? HIT_TARGET_GAIN : 1);
        average = crustNextAverage(envelope, average, gain);

        if (sample % SAMPLES_PER_POINT === 0) {
            curve.push(20 * Math.log10(gain));
        }
    }

    return curve;
}
