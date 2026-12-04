import { audioEngine } from '../../repositories/createWebAudioEngine';

import { readAudioEngine } from './readAudioEngine';

export function getAudioContext(): AudioContext {
    return readAudioEngine().context;
}

export { audioEngine };
