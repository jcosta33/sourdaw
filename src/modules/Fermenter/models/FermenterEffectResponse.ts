/**
 * What the Fermenter's effects do to a signal, for the Effects tab's pictures. Each law is the engine's
 * (`effects.rs` and `voice.rs` in `crates/daw-dsp/src/fermenter/`), and an effect the engine skips leaves the
 * signal as it was.
 */
import { fermenterEffectState, type FermenterEffectValues } from './FermenterEffectChain';
import { REFERENCE_SAMPLE_RATE } from './FermenterWaveReference';

/** The engine's `tanh`: a ratio of polynomials that keeps rising past 1 for inputs beyond 3. */
function engineTanh(x: number): number {
    const square = x * x;
    return (x * (27 + square)) / (27 + 9 * square);
}

/** One sample through a voice's drive, which follows its filter. */
export function voiceDriveOutput(input: number, values: FermenterEffectValues): number {
    if (!fermenterEffectState('voice', values).on) {
        return input;
    }
    return engineTanh(input * (1 + values.voiceDrive));
}

/** A held level through the distortion. Tone is a low pass, which leaves a held level as it is. */
export function distortionOutput(input: number, values: FermenterEffectValues): number {
    if (!fermenterEffectState('distortion', values).on) {
        return input;
    }
    const driven = Math.min(4, Math.max(-4, input * (1 + values.distDrive * 3)));
    return input * (1 - values.distMix) + engineTanh(driven) * values.distMix;
}

/** The boost the engine compressor adds: half the reduction a 0 dBFS signal would get. */
export function compressorMakeupDb(values: FermenterEffectValues): number {
    return values.compRatio > 1 ? ((1 - 1 / values.compRatio) * -values.compThreshold) / 2 : 0;
}

/** A held level through the compressor, in dB. The knee is hard. */
export function compressorLevelDb(inputDb: number, values: FermenterEffectValues): number {
    if (!fermenterEffectState('compressor', values).on) {
        return inputDb;
    }
    const over = Math.max(0, inputDb - values.compThreshold);
    const gain = 10 ** ((compressorMakeupDb(values) - over * (1 - 1 / values.compRatio)) / 20);
    return inputDb + 20 * Math.log10(1 - values.compMix + gain * values.compMix);
}

export type DelayPulse = { ms: number; level: number };

/** A repeat quieter than this is left out. */
const QUIETEST_REPEAT = 0.005;

/**
 * The dry signal at 0 ms, then the repeats of a single pulse that reaches both sides. The first repeat is the
 * pulse itself at the mix's level, and each one after it is the one before times the feedback.
 */
export function delayPulses(values: FermenterEffectValues, spanMs: number): DelayPulse[] {
    if (!fermenterEffectState('delay', values).on) {
        return [{ ms: 0, level: 1 }];
    }
    const pulses = [{ ms: 0, level: 1 - values.delayMix }];
    let level = values.delayMix;
    for (let ms = values.delayTime; ms <= spanMs && level >= QUIETEST_REPEAT; ms += values.delayTime) {
        pulses.push({ ms, level });
        level *= values.delayFeedback;
    }
    return pulses;
}

const CHORUS_BASE_MS = 10;
const CHORUS_DEPTH_MS = 5;
/** Where each side's sweep starts, in cycles. */
const CHORUS_PHASE = { left: 0, right: 0.25 } as const;

/** The chorus's delay this long after it starts, or none while the engine skips it. */
export function chorusDelayMs(seconds: number, side: 'left' | 'right', values: FermenterEffectValues): number {
    if (!fermenterEffectState('chorus', values).on) {
        return 0;
    }
    const cycles = values.chorusRate * seconds + CHORUS_PHASE[side];
    return CHORUS_BASE_MS + CHORUS_DEPTH_MS * values.chorusDepth * Math.sin(2 * Math.PI * cycles);
}

/** The frequency the phaser's four all-pass stages stand at in the middle of their sweep. */
function phaserCentreHz(depth: number): number {
    const min = 200 + (1 - depth) * 800;
    const max = 2000 + depth * 6000;
    return (min + max) / 2;
}

/**
 * The phaser's level at a frequency, held in the middle of its sweep. Each stage turns the phase by
 * -2·atan(tan(w/2) / tan(wc/2)), so the four together leave the level alone, and the notches come from adding
 * the turned signal to the dry one.
 */
export function phaserLevelDb(frequency: number, values: FermenterEffectValues): number {
    if (!fermenterEffectState('phaser', values).on) {
        return 0;
    }
    function warped(hz: number): number {
        return Math.tan((Math.PI * hz) / REFERENCE_SAMPLE_RATE);
    }
    const turn = -8 * Math.atan(warped(frequency) / warped(phaserCentreHz(values.phaserDepth)));
    const wet = values.phaserMix;
    const dry = 1 - wet;
    const power = dry * dry + wet * wet + 2 * dry * wet * Math.cos(turn);
    return 10 * Math.log10(Math.max(power, 1e-12));
}
