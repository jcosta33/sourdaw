export class AutomergeStorageFlushError extends Error {
    readonly committedDocumentCount: number;
    readonly failure: unknown;

    constructor(failure: unknown, committedDocumentCount: number) {
        super(failure instanceof Error ? failure.message : 'Failed to flush an Automerge storage write', {
            cause: failure,
        });
        this.name = 'AutomergeStorageFlushError';
        this.committedDocumentCount = committedDocumentCount;
        this.failure = failure;
    }
}

export class AutomergeStorageTransactionCommittedError extends Error {
    constructor(cause: unknown) {
        super('Automerge storage transaction committed before a later document failed', { cause });
        this.name = 'AutomergeStorageTransactionCommittedError';
    }
}

export class AutomergeStorageTransactionValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AutomergeStorageTransactionValidationError';
    }
}

export class AutomergeStorageWriteConflictError extends AutomergeStorageTransactionValidationError {
    constructor(message: string) {
        super(message);
        this.name = 'AutomergeStorageWriteConflictError';
    }
}

export class AutomergeStorageSnapshotTransactionBlockedError extends AutomergeStorageWriteConflictError {
    constructor(docId: string) {
        super(`Automerge storage write to ${docId} is blocked by the active snapshot transaction`);
        this.name = 'AutomergeStorageSnapshotTransactionBlockedError';
    }
}
