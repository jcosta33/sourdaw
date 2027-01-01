import { createAppError, type AppError } from '#/infra/errors/createAppError';

export type NewerDocumentVersionError = AppError<'NewerDocumentVersion'>;

export const createNewerDocumentVersionError = (message: string): NewerDocumentVersionError =>
    createAppError('NewerDocumentVersion', message);

export function isNewerDocumentVersionError(error: unknown): error is NewerDocumentVersionError {
    return typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'NewerDocumentVersion';
}
