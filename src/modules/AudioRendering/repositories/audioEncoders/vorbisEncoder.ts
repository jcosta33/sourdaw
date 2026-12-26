import { type ExportAudioSource, type ExportByteWriter, type ExportEncodeResult } from '../../models/ExportAudioSource';

import { encodeOggAudio } from './encodeOggAudio';

export function audioBufferToVorbis(
    source: ExportAudioSource,
    onProgress: ((fraction: number) => void) | undefined,
    writer: ExportByteWriter,
    signal?: AbortSignal
): Promise<ExportEncodeResult> {
    return encodeOggAudio({ codec: 'ogg', source, onProgress, writer, signal });
}
