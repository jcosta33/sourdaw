import { createAppError, type AppError } from '#/infra/errors/createAppError';

export type NewerDocumentVersionError = AppError<'NewerDocumentVersion'>;

export function createNewerDocumentVersionError(message: string): NewerDocumentVersionError {
    return createAppError('NewerDocumentVersion', message);
}

export function isNewerDocumentVersionError(error: unknown): error is NewerDocumentVersionError {
    return typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'NewerDocumentVersion';
}
