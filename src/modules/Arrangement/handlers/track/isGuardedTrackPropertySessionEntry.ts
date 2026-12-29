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

function areGuardedReversalLegsValid<TPayload extends { readonly trackId: string }, TValue>(
    config: GuardedTrackPropertySessionEntryConfig<TPayload, TValue>,
    forward: TPayload,
    inverse: TPayload,
    redo: TPayload
): boolean {
    if (inverse.trackId !== forward.trackId || redo.trackId !== forward.trackId) {
        return false;
    }

    const inverseExpected = config.readExpected(inverse);
    const redoExpected = config.readExpected(redo);
    if (inverseExpected === undefined || redoExpected === undefined) {
        return false;
    }
    if (config.isInverseAllowed !== undefined && !config.isInverseAllowed(inverse)) {
        return false;
    }

    const written = config.normalize ? config.normalize(config.readValue(forward)) : config.readValue(forward);
    const stored = config.normalize ? config.normalize(config.readValue(inverse)) : config.readValue(inverse);
    return (
        Object.is(inverseExpected, written) &&
        Object.is(config.readValue(redo), written) &&
        Object.is(redoExpected, stored)
    );
}

/**
 * Validates a persisted track-property undo entry whose inverse and redo are guarded same-track
 * reversals of the forward edit. Rejecting unguarded, cross-track, or mismatched legs stops a
 * reloaded session mirror from overwriting newer track edits on undo or redo.
 */
export function createGuardedTrackPropertySessionEntryValidator<TPayload extends { readonly trackId: string }, TValue>(
    config: GuardedTrackPropertySessionEntryConfig<TPayload, TValue>
): (entry: HandlerSessionActionEntry) => boolean {
    return (entry: HandlerSessionActionEntry): boolean => {
        const forward = config.readPayload(entry.action);
        if (forward === null) {
            return false;
        }
        if (config.forbidForwardGuard && config.readExpected(forward) !== undefined) {
            return false;
        }
        if (config.isForwardAllowed !== undefined && !config.isForwardAllowed(forward)) {
            return false;
        }
        if (entry.inverseAction === null) {
            return entry.redoAction === undefined;
        }

        const inverse = config.readPayload(entry.inverseAction);
        const redo = config.readPayload(entry.redoAction);
        if (inverse === null || redo === null) {
            return false;
        }
        return areGuardedReversalLegsValid(config, forward, inverse, redo);
    };
}
