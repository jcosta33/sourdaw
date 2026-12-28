import { type ExportAudioSource } from '../../models/ExportAudioSource';

import { planWavLayout } from './planWavLayout';

export function getWavByteLength(
    buffer: Pick<ExportAudioSource, 'length' | 'numberOfChannels'>,
    bitDepth: 16 | 24 | 32
): number {
    const dataLength = buffer.length * buffer.numberOfChannels * (bitDepth / 8);
    return planWavLayout(bitDepth, dataLength).totalLength;
}
