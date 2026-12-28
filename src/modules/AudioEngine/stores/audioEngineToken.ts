import { createDependencyToken } from '#/infra/di/DependencyToken';

import { type AudioEngine } from '../models/AudioEngineState';

/**
 * The one holder of the running audio engine, filled by the composition root. It is a store, not a
 * use case, so the repositories that read the engine and the use cases that read it share one key.
 */
export const AudioEngineToken = createDependencyToken<AudioEngine>(
    'AudioEngine',
    'registerDeviceEnginePorts in src/app/registerDeviceEnginePorts.ts'
);
