import { createAppError, type AppError } from '#/infra/errors/createAppError';

export type ProjectVersionTooNewError = AppError<'ProjectVersionTooNew'>;

export function createProjectVersionTooNewError(message: string): ProjectVersionTooNewError {
    return createAppError('ProjectVersionTooNew', message);
}

export function isProjectVersionTooNewError(error: unknown): error is ProjectVersionTooNewError {
    return typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'ProjectVersionTooNew';
}
