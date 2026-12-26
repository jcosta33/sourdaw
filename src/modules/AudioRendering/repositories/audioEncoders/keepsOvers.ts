import { type ExportAudioSource } from '../../models/ExportAudioSource';

/** A float file is the one delivery that stores samples above full scale, unless normalisation asked for a level. */
export function keepsOvers(source: Pick<ExportAudioSource, 'normalized'>, bitDepth: 16 | 24 | 32): boolean {
    return bitDepth === 32 && !source.normalized;
}
