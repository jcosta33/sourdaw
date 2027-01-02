export type ProjectFileTooLargeReason =
    | 'in-memory-download'
    | 'single-recording-wav-limit'
    | 'project-metadata-limit'
    | 'entry-count-limit'
    | 'archive-limit';

export type ProjectFileTooLargeErrorOptions = {
    cause?: unknown;
    reason?: ProjectFileTooLargeReason;
    limitBytes?: number;
    actualBytes?: number;
};

/** The project's audio or document is too large for one guarded portable project file. */
export class ProjectFileTooLargeError extends Error {
    override readonly name = 'ProjectFileTooLargeError';
    readonly reason?: ProjectFileTooLargeReason;
    readonly limitBytes?: number;
    readonly actualBytes?: number;

    constructor(message: string, options?: ProjectFileTooLargeErrorOptions) {
        super(message, options);
        this.reason = options?.reason;
        this.limitBytes = options?.limitBytes;
        this.actualBytes = options?.actualBytes;
    }
}

export function isProjectFileTooLargeError(error: unknown): error is ProjectFileTooLargeError {
    return error instanceof ProjectFileTooLargeError;
}
