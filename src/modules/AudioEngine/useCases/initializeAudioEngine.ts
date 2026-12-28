import { registerBuiltinFaustDSP } from '#/modules/PluginHost/useCases';

import { ensureAudioEngineInitialized } from './ensureAudioEngineInitialized';

/** Initialize the app's engine and register built-in DSP hosts at boot. */
export async function initializeAudioEngine(): Promise<void> {
    await ensureAudioEngineInitialized();
    registerBuiltinFaustDSP();
}
