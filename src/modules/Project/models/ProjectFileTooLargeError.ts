/** The project's audio or document is too large for one guarded portable project file. */
export class ProjectFileTooLargeError extends Error {
    override readonly name = 'ProjectFileTooLargeError';

    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options);
    }
}

export function isProjectFileTooLargeError(error: unknown): error is ProjectFileTooLargeError {
    return error instanceof ProjectFileTooLargeError;
}
