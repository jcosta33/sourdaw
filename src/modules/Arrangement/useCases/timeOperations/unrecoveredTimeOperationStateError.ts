export class UnrecoveredTimeOperationStateError extends Error {
    readonly originalFailure: unknown;
    readonly compensationFailures: readonly unknown[];

    constructor(originalFailure: unknown, compensationFailures: readonly unknown[]) {
        super('Time operation restore left unrecovered partial state', {
            cause: new AggregateError(
                [originalFailure, ...compensationFailures],
                'Time operation publication and compensation both failed'
            ),
        });
        this.name = 'UnrecoveredTimeOperationStateError';
        this.originalFailure = originalFailure;
        this.compensationFailures = compensationFailures;
    }
}
