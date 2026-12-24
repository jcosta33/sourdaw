import { engineSelector } from './FermenterEngineSelector';
import { type FermenterOscillatorPatch, fermenterOscillatorShape } from './FermenterOscillatorShape';
import { type FermenterPatch } from './FermenterPatch';
import { warpShape } from './FermenterWarp';

export type FermenterWaveLinesPatch = FermenterOscillatorPatch & Pick<FermenterPatch, 'warpMode' | 'warpAmount'>;

/**
 * The lines of the oscillator picture, or the statement that this engine has none to calculate and the
 * picture has to show real output.
 */
export type FermenterWaveLines = { kind: 'calculated'; lines: readonly Float32Array[] } | { kind: 'realOutput' };

const LINE_COUNT = 15;

/** A line without its own mean, as a scope without DC shows it; Squeeze adds an offset nobody hears. */
function centred(samples: Float32Array): Float32Array {
    const mean = samples.reduce((sum, sample) => sum + sample, 0) / samples.length;
    return samples.map((sample) => sample - mean);
}

/** One scale for all lines: the tallest reaches 1, and lines that are all quieter than that stay small. */
function scaledTogether(lines: readonly Float32Array[]): Float32Array[] {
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

    const mode = engineSelector(patch.warpMode, 6);
    const amount = Math.min(1, Math.max(0, patch.warpAmount));
    const lines = Array.from({ length: LINE_COUNT }, (_, line) =>
        centred(warpShape(shape.samples, shape.warpPhases, mode, (amount * line) / (LINE_COUNT - 1)))
    );

    return { kind: 'calculated', lines: scaledTogether(lines) };
}
