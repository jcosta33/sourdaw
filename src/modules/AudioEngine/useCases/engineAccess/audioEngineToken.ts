import { Container } from '#/infra/di/Container';
import { createDependencyToken } from '#/infra/di/DependencyToken';

import { audioEngine } from '../../repositories/createWebAudioEngine';

import type { AudioEngine } from '../../models/AudioEngineState';

export const AudioEngineToken = createDependencyToken<AudioEngine>(
    'AudioEngine',
    'registerDeviceEnginePorts in src/app/registerDeviceEnginePorts.ts'
);

export function registerAudioEngine(): void {
    Container.set(AudioEngineToken, audioEngine);
}
