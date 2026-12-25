import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

type GuardedTrackPropertySessionEntryConfig<TPayload extends { readonly trackId: string }, TValue> = {
    readonly readPayload: (action: HandlerSessionActionEntry['action'] | undefined) => TPayload | null;
    readonly readValue: (payload: TPayload) => TValue;
    readonly readExpected: (payload: TPayload) => TValue | undefined;
    readonly forbidForwardGuard: boolean;
    readonly normalize?: (value: TValue) => TValue;
    readonly isForwardAllowed?: (payload: TPayload) => boolean;
    readonly isInverseAllowed?: (payload: TPayload) => boolean;
};

/**
 * Validates a persisted track-property undo entry whose inverse and redo are guarded same-track
 * reversals of the forward edit. Rejecting unguarded, cross-track, or mismatched legs stops a
 * reloaded session mirror from overwriting newer track edits on undo or redo.
 */
export function createGuardedTrackPropertySessionEntryValidator<TPayload extends { readonly trackId: string }, TValue>(
    config: GuardedTrackPropertySessionEntryConfig<TPayload, TValue>
): (entry: HandlerSessionActionEntry) => boolean {
    const { readPayload, readValue, readExpected, forbidForwardGuard, normalize, isForwardAllowed, isInverseAllowed } =
        config;

    return (entry: HandlerSessionActionEntry): boolean => {
        const forward = readPayload(entry.action);
        if (forward === null) {
            return false;
        }
        if (forbidForwardGuard && readExpected(forward) !== undefined) {
            return false;
        }
        if (isForwardAllowed !== undefined && !isForwardAllowed(forward)) {
            return false;
        }
        if (entry.inverseAction === null) {
            return entry.redoAction === undefined;
        }

        const inverse = readPayload(entry.inverseAction);
        const redo = readPayload(entry.redoAction);
        if (inverse === null || redo === null) {
            return false;
        }
        if (inverse.trackId !== forward.trackId || redo.trackId !== forward.trackId) {
            return false;
        }

        const inverseExpected = readExpected(inverse);
        const redoExpected = readExpected(redo);
        if (inverseExpected === undefined || redoExpected === undefined) {
            return false;
        }
        if (isInverseAllowed !== undefined && !isInverseAllowed(inverse)) {
            return false;
        }

        const written = normalize ? normalize(readValue(forward)) : readValue(forward);
        const stored = normalize ? normalize(readValue(inverse)) : readValue(inverse);
        return (
            Object.is(inverseExpected, written) &&
            Object.is(readValue(redo), written) &&
            Object.is(redoExpected, stored)
        );
    };
}
