import { measureDutchOvenDecayInWorker } from '../repositories/dutchOvenDecay/measureDutchOvenDecayInWorker';

import { getAudioSampleRate } from './engineAccess/getAudioSampleRate';
import { engineParameterAdmissionRegistry } from './engineParameterAdmissionRegistry';

import type { DutchOvenDecay } from '../models/DutchOvenDecay';

/**
 * How long a Dutch Oven with these device parameters rings at each third-octave
 * band, measured from its engine at the session's sample rate. Aborting the
 * signal cancels this measurement and no other.
 */
export function measureDutchOvenDecay(
    parameterValues: Readonly<Record<string, number>>,
    signal: AbortSignal
): Promise<DutchOvenDecay> {
    return measureDutchOvenDecayInWorker(
        {
            parameterValues: engineParameterAdmissionRegistry.resolve({ type: 'dutch-oven', parameterValues }),
            sampleRate: getAudioSampleRate(),
        },
        signal
    );
}
