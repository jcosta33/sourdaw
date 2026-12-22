import { isAudioExportTooLarge, type AudioExportTooLargeError } from '../errors/AudioExportTooLargeError';

/** Whether packing audio failed because a buffer is too long to encode. */
export function isAudioExportTooLargeError(error: unknown): error is AudioExportTooLargeError {
    return isAudioExportTooLarge(error);
}
