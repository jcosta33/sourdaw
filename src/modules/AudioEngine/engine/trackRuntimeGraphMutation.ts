export type TrackNodeRuntimeGraphMutation = Readonly<{
    application: 'applied' | 'needs-reconcile';
    reason: string;
}>;

export type AsyncRuntimeGraphMutation = TrackNodeRuntimeGraphMutation;

/**
 * A TrackNode mutation changed live topology before its final graph operation
 * threw. The AudioEngine owns invalidation, so callers must not infer rollback.
 */
export class RuntimeGraphMutationFailure extends Error {
    constructor(
        public readonly mutation: TrackNodeRuntimeGraphMutation,
        public readonly cause: unknown,
        /** Failed compensation operation, if the original live mutation was not restored. */
        public readonly rollbackError?: unknown
    ) {
        super(cause instanceof Error ? cause.message : String(cause));
        this.name = 'RuntimeGraphMutationFailure';
    }
}

export type TrackNodeRuntimeGraphRejection = Readonly<{
    reason: string;
}>;

/** A prepared graph mutation failed before an untrusted live effect remained. */
export class RuntimeGraphMutationRejected extends Error {
    public readonly rejection: TrackNodeRuntimeGraphRejection;

    constructor(
        reason: string,
        public readonly cause: unknown
    ) {
        super(cause instanceof Error ? cause.message : String(cause));
        this.name = 'RuntimeGraphMutationRejected';
        this.rejection = Object.freeze({ reason });
    }
}
