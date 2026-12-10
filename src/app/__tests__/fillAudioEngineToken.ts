import { Container } from '#/infra/di/Container';
import {
    AudioEngineToken,
    createAudioEngine,
    type readAudioEngine,
    registerAudioEngine,
} from '#/modules/AudioEngine/useCases';

type AudioEngine = ReturnType<typeof readAudioEngine>;

let defaultEngine: AudioEngine | null = null;

/**
 * Registers the audio engine the way the composition root does. With no argument it registers one
 * engine built over the setup file's stubbed `AudioContext`, shared by the spec file; pass a double
 * when the spec drives the engine's behaviour. `injectDependencies` clears the container, so call
 * this again after it.
 */
export function fillAudioEngineToken(engine?: AudioEngine): void {
    if (engine === undefined) {
        defaultEngine ??= createAudioEngine();
        registerAudioEngine(defaultEngine);
        return;
    }
    Container.set(AudioEngineToken, engine);
}
