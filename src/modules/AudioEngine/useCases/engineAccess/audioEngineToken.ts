import { Container } from '#/infra/di/Container';

import { AudioEngineToken } from '../../stores/audioEngineToken';

import type { AudioEngine } from '../../models/AudioEngineState';

export { AudioEngineToken };

export function registerAudioEngine(engine: AudioEngine): void {
    Container.set(AudioEngineToken, engine);
}
