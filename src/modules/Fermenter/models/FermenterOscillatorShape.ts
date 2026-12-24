import { type FermenterAdditivePatch, additiveShape } from './FermenterAdditiveShape';
import { analogShape } from './FermenterAnalogShape';
import { engineSelector } from './FermenterEngineSelector';
import { type FermenterFmPatch, fmShape } from './FermenterFmShape';
import { type FermenterPatch } from './FermenterPatch';
import { effectiveUnisonVoices } from './FermenterUnisonVoices';
import { REFERENCE_PHASES, REFERENCE_SAMPLE_COUNT } from './FermenterWaveReference';
import { wavetableShape } from './FermenterWavetableShape';

export type FermenterOscillatorPatch = Pick<
    FermenterPatch,
    'oscEngine' | 'oscWaveform' | 'pulseWidth' | 'unisonVoices'
> &
    FermenterFmPatch &
    FermenterAdditivePatch;

/**
 * What the oscillator of a patch plays before the warp. String, Granular and Sampler start from noise or a
 * recording, so no shape can be worked out for them from the patch.
 */
export type FermenterOscillatorShape =
    { kind: 'calculated'; samples: Float32Array; warpPhases: Readonly<Float32Array> } | { kind: 'realOutput' };

const WAVETABLE_ENGINE = 0;
const ANALOG_ENGINE = 1;
const FM_ENGINE = 2;
const ADDITIVE_ENGINE = 5;

/**
 * The phase the warp gets from an engine whose own oscillator it never reads: `Voice::render` asks the idle
 * wavetable or analog oscillator, which stays where note start left it. So Sync only fades and Formant only
 * raises on FM, Additive and Analog with unison.
 */
const STANDING_PHASES: Readonly<Float32Array> = new Float32Array(REFERENCE_SAMPLE_COUNT);

export function fermenterOscillatorShape(patch: FermenterOscillatorPatch): FermenterOscillatorShape {
    const engine = engineSelector(patch.oscEngine, 6);
    const waveform = engineSelector(patch.oscWaveform, 3);
    const hasUnison = effectiveUnisonVoices(patch.unisonVoices) > 1;

    if (engine === WAVETABLE_ENGINE) {
        return { kind: 'calculated', samples: wavetableShape(waveform), warpPhases: REFERENCE_PHASES };
    }
    if (engine === ANALOG_ENGINE) {
        // The unison bank holds wavetable oscillators only, so Analog with unison plays the wavetable.
        if (hasUnison) {
            return { kind: 'calculated', samples: wavetableShape(waveform), warpPhases: STANDING_PHASES };
        }
        return { kind: 'calculated', samples: analogShape(waveform, patch.pulseWidth), warpPhases: REFERENCE_PHASES };
    }
    if (engine === FM_ENGINE) {
        return { kind: 'calculated', samples: fmShape(patch), warpPhases: STANDING_PHASES };
    }
    if (engine === ADDITIVE_ENGINE) {
        return { kind: 'calculated', samples: additiveShape(patch), warpPhases: STANDING_PHASES };
    }
    return { kind: 'realOutput' };
}
