import { writeWav } from './readWav';

export const FIXTURE_SAMPLE_RATE = 48_000;
const CLIP_DURATION_SECONDS = 2;

function adsrEnvelope(localTime: number, noteDuration: number, attack: number, release: number): number {
    if (localTime < 0 || localTime >= noteDuration) {
        return 0;
    }
    if (localTime < attack) {
        return localTime / attack;
    }
    const releaseStart = Math.max(attack, noteDuration - release);
    if (localTime >= releaseStart) {
        return Math.max(0, (noteDuration - localTime) / release);
    }
    return 1;
}

function encodeMonoWav(samples: Float32Array, sampleRate: number): Uint8Array {
    return writeWav({
        sampleRate,
        channels: [samples],
        format: 'pcm16',
    });
}

/** Deterministic 2 s mono bass riff with fundamental + 2nd/3rd harmonics. */
export function synthesizeBassLineWav(sampleRate = FIXTURE_SAMPLE_RATE): Uint8Array {
    const length = sampleRate * CLIP_DURATION_SECONDS;
    const samples = new Float32Array(length);
    const notes = [82.41, 82.41, 98.0, 110.0, 82.41, 73.42, 82.41, 98.0];
    const stepSeconds = CLIP_DURATION_SECONDS / notes.length;

    for (let frame = 0; frame < length; frame++) {
        const time = frame / sampleRate;
        const step = Math.min(notes.length - 1, Math.floor(time / stepSeconds));
        const localTime = time - step * stepSeconds;
        const freq = notes[step]!;
        const env = adsrEnvelope(localTime, stepSeconds * 0.9, 0.008, 0.04) * Math.exp(-localTime * 2.5);
        const wave =
            0.65 * Math.sin(2 * Math.PI * freq * time) +
            0.25 * Math.sin(2 * Math.PI * freq * 2 * time) +
            0.12 * Math.sin(2 * Math.PI * freq * 3 * time);
        samples[frame] = 0.55 * env * wave;
    }
    return encodeMonoWav(samples, sampleRate);
}

function synthesizeFormantVocal(
    sampleRate: number,
    durationSeconds: number,
    frequencies: readonly number[],
    formants: readonly [number, number, number]
): Uint8Array {
    const length = sampleRate * durationSeconds;
    const samples = new Float32Array(length);
    const stepSeconds = durationSeconds / frequencies.length;

    for (let frame = 0; frame < length; frame++) {
        const time = frame / sampleRate;
        const step = Math.min(frequencies.length - 1, Math.floor(time / stepSeconds));
        const localTime = time - step * stepSeconds;
        const f0 = frequencies[step]!;
        const vibrato = 1 + 0.006 * Math.sin(2 * Math.PI * 5.2 * time);
        const pitch = f0 * vibrato;
        const env = adsrEnvelope(localTime, stepSeconds * 0.92, 0.025, 0.06);

        let sum = 0;
        for (let harmonic = 1; harmonic <= 14; harmonic++) {
            const freq = pitch * harmonic;
            if (freq >= sampleRate * 0.45) {
                break;
            }
            const f1 = Math.exp(-(((freq - formants[0]) / 180) ** 2));
            const f2 = 0.65 * Math.exp(-(((freq - formants[1]) / 260) ** 2));
            const f3 = 0.35 * Math.exp(-(((freq - formants[2]) / 400) ** 2));
            const weight = (0.15 + f1 + f2 + f3) / Math.sqrt(harmonic);
            sum += weight * Math.sin(2 * Math.PI * freq * time);
        }
        samples[frame] = 0.25 * env * sum;
    }
    return encodeMonoWav(samples, sampleRate);
}

export function synthesizeVocalTakeAWav(sampleRate = FIXTURE_SAMPLE_RATE): Uint8Array {
    return synthesizeFormantVocal(
        sampleRate,
        4,
        [196.0, 220.0, 246.94, 220.0, 196.0, 220.0, 246.94, 196.0],
        [520, 1450, 2650]
    );
}

export function synthesizeVocalTakeBWav(sampleRate = FIXTURE_SAMPLE_RATE): Uint8Array {
    return synthesizeFormantVocal(
        sampleRate,
        4,
        [261.63, 293.66, 329.63, 293.66, 349.23, 329.63, 293.66, 261.63],
        [720, 1850, 3250]
    );
}

/** Deterministic 2 s mono multi-harmonic synth chord spanning low/mid/high bands. */
export function synthesizeSynthChordWav(sampleRate = FIXTURE_SAMPLE_RATE): Uint8Array {
    const length = sampleRate * CLIP_DURATION_SECONDS;
    const samples = new Float32Array(length);
    const chord = [130.81, 196.0, 261.63, 329.63, 493.88];

    for (let frame = 0; frame < length; frame++) {
        const time = frame / sampleRate;
        const env = adsrEnvelope(time, CLIP_DURATION_SECONDS, 0.04, 0.15);
        let sum = 0;
        for (const root of chord) {
            for (let harmonic = 1; harmonic <= 8; harmonic++) {
                const freq = root * harmonic;
                if (freq >= sampleRate * 0.45) {
                    break;
                }
                sum += (1 / (harmonic * 1.4)) * Math.sin(2 * Math.PI * freq * time);
            }
        }
        samples[frame] = (0.14 * env * sum) / chord.length;
    }
    return encodeMonoWav(samples, sampleRate);
}

/** Deterministic 2 s mono kick pattern with four pitched sine-sweep pulses. */
export function synthesizeMixKickWav(sampleRate = FIXTURE_SAMPLE_RATE): Uint8Array {
    const length = sampleRate * CLIP_DURATION_SECONDS;
    const samples = new Float32Array(length);
    const beatSeconds = 0.5;

    for (let frame = 0; frame < length; frame++) {
        const time = frame / sampleRate;
        const localTime = time % beatSeconds;
        const env = Math.exp(-localTime * 11) * Math.min(1, localTime / 0.002);
        const instantFreq = 48 + 115 * Math.exp(-localTime * 28);
        const phase = 2 * Math.PI * (48 * localTime + (115 / 28) * (1 - Math.exp(-localTime * 28)));
        const click =
            localTime < 0.01 ? 0.25 * Math.exp(-localTime * 400) * Math.sin(2 * Math.PI * 2400 * localTime) : 0;
        samples[frame] = 0.72 * env * Math.sin(phase + instantFreq * 0.0001) + click;
    }
    return encodeMonoWav(samples, sampleRate);
}

/** Deterministic 2 s mono harmonic pad spanning low, mid, and high bands. */
export function synthesizeMixPadWav(sampleRate = FIXTURE_SAMPLE_RATE): Uint8Array {
    const length = sampleRate * CLIP_DURATION_SECONDS;
    const samples = new Float32Array(length);
    const partials: readonly (readonly [number, number])[] = [
        [110.0, 0.35],
        [220.0, 0.25],
        [329.63, 0.2],
        [440.0, 0.18],
        [659.25, 0.14],
        [1318.5, 0.09],
        [2637.0, 0.06],
        [3520.0, 0.04],
    ];

    for (let frame = 0; frame < length; frame++) {
        const time = frame / sampleRate;
        const env = adsrEnvelope(time, CLIP_DURATION_SECONDS, 0.08, 0.15);
        let sum = 0;
        for (const [freq, amp] of partials) {
            sum += amp * Math.sin(2 * Math.PI * freq * time);
        }
        samples[frame] = 0.45 * env * sum;
    }
    return encodeMonoWav(samples, sampleRate);
}

export const SYNTHETIC_AUDIO_BUILDERS = {
    'bass-line.wav': synthesizeBassLineWav,
    'vocal-take-a.wav': synthesizeVocalTakeAWav,
    'vocal-take-b.wav': synthesizeVocalTakeBWav,
    'synth-chord.wav': synthesizeSynthChordWav,
    'mix-kick.wav': synthesizeMixKickWav,
    'mix-pad.wav': synthesizeMixPadWav,
} as const;
