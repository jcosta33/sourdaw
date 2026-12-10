import { readAudioEngine } from '../engineAccess/readAudioEngine';

export function createBufferSource(): AudioBufferSourceNode {
    return readAudioEngine().context.createBufferSource();
}
