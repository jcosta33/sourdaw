import { Container } from '#/infra/di/Container';

import { AudioEngineToken } from '../../models/AudioEngineToken';

import type { AudioEngine } from '../../models/AudioEngineState';

export { AudioEngineToken };

export function registerAudioEngine(engine: AudioEngine): void {
    Container.set(AudioEngineToken, engine);
}
