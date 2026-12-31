import {
    DECAY_BAND_FREQUENCIES_HZ,
    type DecayEngine,
    type DecayEngineHost,
    type DutchOvenDecay,
    type DutchOvenDecayRequest,
} from '../models/DutchOvenDecay';
import { applyProofChamberParam, listOfflineReplayedParameters } from '../models/OfflineParamReplay';

import { measureBandDecay } from './measureBandDecay';
import { renderWetImpulseResponse } from './renderWetImpulseResponse';

/** The `algorithm` number the engine dispatches to its reverse reverb. */
const REVERSE_ALGORITHM = 6;

function findNoDecayCause(
    engine: DecayEngine,
    parameterValues: DutchOvenDecayRequest['parameterValues']
): 'reverse' | 'freeze' | null {
    if (Math.trunc(parameterValues.algorithm ?? 0) === REVERSE_ALGORITHM) {
        return 'reverse';
    }
    // A stored freeze holds only an engine that answers to it.
    const names: unknown = JSON.parse(engine.get_param_names());
    const holds = Array.isArray(names) && names.includes('freeze');
    return holds && (parameterValues.freeze ?? 0) > 0.5 ? 'freeze' : null;
}

/**
 * How long a Dutch Oven with these parameters rings in each third-octave band,
 * measured on an engine of its own: the saved parameters replayed as an offline
 * render replays them, then full wet, so the dry signal is no part of it.
 */
export function computeDutchOvenDecay(
    host: DecayEngineHost,
    { parameterValues, sampleRate }: DutchOvenDecayRequest
): DutchOvenDecay {
    const replayed = listOfflineReplayedParameters('dutch-oven', parameterValues);
    const createEngine = (): DecayEngine => {
        const engine = host.createEngine(sampleRate);
        for (const [name, value] of replayed) {
            applyProofChamberParam(engine, name, value);
        }
        applyProofChamberParam(engine, 'mix', 1);
        return engine;
    };

    const engine = createEngine();
    try {
        const cause = findNoDecayCause(engine, parameterValues);
        if (cause) {
            return { state: 'no-decay-time', cause };
        }
        const response = renderWetImpulseResponse(host.memory, engine, createEngine, sampleRate);
        const audible = DECAY_BAND_FREQUENCIES_HZ.filter((frequencyHz) => frequencyHz < sampleRate / 2);
        return { state: 'decays', bands: measureBandDecay(response, sampleRate, audible) };
    } finally {
        engine.free();
    }
}
