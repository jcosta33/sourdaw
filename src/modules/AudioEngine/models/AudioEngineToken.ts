import { createDependencyToken } from '#/infra/di/DependencyToken';

import { type AudioEngine } from './AudioEngineState';

/**
 * The one holder of the running audio engine. It lives beside the engine's type, not in `useCases/`,
 * so the repositories that read the engine and the use cases that read it share one key.
 */
export const AudioEngineToken = createDependencyToken<AudioEngine>(
    'AudioEngine',
    'registerDeviceEnginePorts in src/app/registerDeviceEnginePorts.ts'
);
