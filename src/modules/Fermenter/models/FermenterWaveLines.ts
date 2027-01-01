import { type FermenterOscillatorPatch, fermenterOscillatorShape } from './FermenterOscillatorShape';
import { type FermenterPatch } from './FermenterPatch';
import { warpShape } from './FermenterWarp';

export type FermenterWaveLinesPatch = FermenterOscillatorPatch & Pick<FermenterPatch, 'warpMode' | 'warpAmount'>;

/**
 * The lines of the oscillator picture, or the statement that this engine has none to calculate and the
 * picture has to show real output.
 */
export type FermenterWaveLines = { kind: 'calculated'; lines: readonly Float32Array[] } | { kind: 'realOutput' };

export const LINE_COUNT = 15;

/** The height the lines are laid out for. A shorter picture has fewer and lower lines. */
const FULL_LINES_HEIGHT = 220;

/** How many lines a picture of this height shows, and what share of their full height each has. */
export function waveLinesLayout(height: number): { count: number; heightShare: number } {
    const heightShare = Math.min(1, height / FULL_LINES_HEIGHT);
    return { count: 1 + Math.round((LINE_COUNT - 1) * heightShare), heightShare };
}

/** The fields the lines follow and no others, so that a change elsewhere in the patch redraws nothing. */
export function waveLinesPatch(patch: FermenterWaveLinesPatch): FermenterWaveLinesPatch {
    return {
        oscEngine: patch.oscEngine,
        oscWaveform: patch.oscWaveform,
        pulseWidth: patch.pulseWidth,
        unisonVoices: patch.unisonVoices,
        fmAlgorithm: patch.fmAlgorithm,
        fmRatio1: patch.fmRatio1,
        fmRatio2: patch.fmRatio2,
        fmRatio3: patch.fmRatio3,
        fmRatio4: patch.fmRatio4,
        fmLevel1: patch.fmLevel1,
        fmLevel2: patch.fmLevel2,
        fmLevel3: patch.fmLevel3,
        fmLevel4: patch.fmLevel4,
        fmFeedback: patch.fmFeedback,
        fmModAmount: patch.fmModAmount,
        additivePartials: patch.additivePartials,
        additiveTilt: patch.additiveTilt,
        additiveOdd: patch.additiveOdd,
        additiveInharm: patch.additiveInharm,
        warpMode: patch.warpMode,
        warpAmount: patch.warpAmount,
    };
}

/** A line without its own mean, as a scope without DC shows it; Squeeze adds an offset nobody hears. */
function centred(samples: Float32Array): Float32Array {
    const mean = samples.reduce((sum, sample) => sum + sample, 0) / samples.length;
    return samples.map((sample) => sample - mean);
}

/** One scale for all lines: the tallest reaches 1, and lines that are all quieter than that stay small. */
export function scaledTogether(lines: readonly Float32Array[]): Float32Array[] {
    let tallest = 1;
    for (const line of lines) {
        for (const sample of line) {
            tallest = Math.max(tallest, Math.abs(sample));
        }
    }

    return lines.map((line) => line.map((sample) => sample / tallest));
}

/**
 * Fifteen lines of two periods each, back to front: the warp amount rises evenly from none to the patch's
 * own. Filter, envelopes and effects are not part of the shape.
 */
export function fermenterWaveLines(patch: FermenterWaveLinesPatch): FermenterWaveLines {
    const shape = fermenterOscillatorShape(patch);
    if (shape.kind === 'realOutput') {
        return shape;
    }

    const amount = Math.min(1, Math.max(0, patch.warpAmount));
    const lines = Array.from({ length: LINE_COUNT }, (_, line) =>
        centred(warpShape(shape.samples, shape.warpPhases, patch.warpMode, (amount * line) / (LINE_COUNT - 1)))
    );

    return { kind: 'calculated', lines: scaledTogether(lines) };
}
