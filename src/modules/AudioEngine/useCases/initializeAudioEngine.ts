import { inject } from '#/infra/di/inject';
import { registerBuiltinFaustDSP } from '#/modules/PluginHost/useCases';

import { AudioEngineToken } from './engineAccess/audioEngineToken';

/** Complete the current engine's cached worklet registration before building live strips. */
export const ensureAudioEngineInitialized = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function ensureAudioEngineInitialized(): Promise<void> {
            return audioEngine.initialize();
        }
);

/** Initialize the app's engine and register built-in DSP hosts at boot. */
export async function initializeAudioEngine(): Promise<void> {
    await ensureAudioEngineInitialized();
    registerBuiltinFaustDSP();
}
