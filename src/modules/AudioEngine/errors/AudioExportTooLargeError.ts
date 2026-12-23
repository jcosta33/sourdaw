import { createAppError, type AppError } from '#/infra/errors/createAppError';
import { isAppError } from '#/infra/errors/isAppError';

/** One buffer's audio is too long for this engine to hold as text, so no
 * project file can carry it (#3778). */
export type AudioExportTooLargeError = AppError<'AudioExportTooLarge'>;

export const createAudioExportTooLargeError = (cause: unknown): AudioExportTooLargeError =>
    createAppError('AudioExportTooLarge', 'The audio is too long to encode into a project file', {}, cause);

export const isAudioExportTooLarge = (error: unknown): error is AudioExportTooLargeError =>
    isAppError(error) && error._tag === 'AudioExportTooLarge';
