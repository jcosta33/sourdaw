import { Container } from '#/infra/di/Container';

import { AudioEngineToken } from './audioEngineToken';

import type { AudioEngine } from '../../models/AudioEngineState';

export function readAudioEngine(): AudioEngine {
    return Container.get(AudioEngineToken);
}
