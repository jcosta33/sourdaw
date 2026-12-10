import { Container } from '#/infra/di/Container';
import { AudioEngineToken, type readAudioEngine, registerAudioEngine } from '#/modules/AudioEngine/useCases';

type AudioEngine = ReturnType<typeof readAudioEngine>;

/**
 * Registers the audio engine the way the composition root does. With no argument it registers
 * the module's own engine, which is the spec's double when it mocks the engine repository.
 * `injectDependencies` clears the container, so call this again after it.
 */
export function fillAudioEngineToken(engine?: AudioEngine): void {
    if (engine === undefined) {
        registerAudioEngine();
        return;
    }
    Container.set(AudioEngineToken, engine);
}
