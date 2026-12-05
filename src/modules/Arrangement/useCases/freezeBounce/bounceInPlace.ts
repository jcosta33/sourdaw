import { type HandlerCommitValidation } from '#/utils/handlerContract';

import { bounceTrack, type BounceOptions, type BounceTransactionScope } from './bounceTrack';

type BounceInPlaceOptions = {
    /** Forwarded to `bounceTrack`; see `BounceOptions.recordUndoEntry`. */
    recordUndoEntry?: boolean;
    /** Forwarded to `bounceTrack`; see `BounceOptions.transactionScope`. */
    transactionScope?: BounceTransactionScope;
    /** Forwarded to `bounceTrack`; see `BounceOptions.deferUndoEntry`. */
    deferUndoEntry?: (file: () => void) => void;
    /** Forwarded to `bounceTrack`; see `BounceOptions.signal`. */
    signal?: AbortSignal;
    /** Forwarded to `bounceTrack`; see `BounceOptions.onCommitValidation`. */
    onCommitValidation?: (validation: HandlerCommitValidation) => void;
};

export async function bounceInPlace(trackId: string, options?: BounceInPlaceOptions): Promise<boolean> {
    const bounceOptions: BounceOptions = {
        includeInserts: true,
        includeSends: false,
        includeAutomation: true,
        normalization: 'protection',
        tailHandling: 'auto',
        destination: 'replace',
    };
    if (options?.recordUndoEntry !== undefined) {
        bounceOptions.recordUndoEntry = options.recordUndoEntry;
    }
    if (options?.transactionScope !== undefined) {
        bounceOptions.transactionScope = options.transactionScope;
    }
    if (options?.deferUndoEntry !== undefined) {
        bounceOptions.deferUndoEntry = options.deferUndoEntry;
    }
    if (options?.signal !== undefined) {
        bounceOptions.signal = options.signal;
    }
    if (options?.onCommitValidation !== undefined) {
        bounceOptions.onCommitValidation = options.onCommitValidation;
    }
    return bounceTrack(trackId, bounceOptions);
}
