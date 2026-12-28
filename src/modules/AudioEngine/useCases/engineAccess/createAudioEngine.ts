import { Container } from '#/infra/di/Container';
import { isFaustModule } from '#/modules/PluginHost/useCases';

import { AudioEngineInternalsToken, composeWebAudioEngine } from '../../repositories/createWebAudioEngine';

import type { AudioEngine } from '../../models/AudioEngineState';

/** Builds the engine the composition root registers on `AudioEngineToken`. */
export function createAudioEngine(): AudioEngine {
    const { engine, internals } = composeWebAudioEngine(isFaustModule);
    Container.set(AudioEngineInternalsToken, internals);
    return engine;
}
