import { type HandlerCommitValidation } from '#/utils/handlerContract';

import {
    bounceTrack,
    type BounceOptions,
    type BounceTransactionScope,
    type PreparedBounceTrackWrite,
} from './bounceTrack';

type BounceInPlaceOptions = {
    /** Forwarded to `bounceTrack`; see `BounceOptions.recordUndoEntry`. */
    recordUndoEntry?: boolean;
    /** Forwarded to `bounceTrack`; see `BounceOptions.transactionScope`. */
    transactionScope?: BounceTransactionScope;
    /** Forwarded to `bounceTrack`; see `BounceOptions.deferUndoEntry`. */
    deferUndoEntry?: (file: () => void) => void;
    /** Forwarded to `bounceTrack`; see `BounceOptions.deferTrackWrite`. */
    deferTrackWrite?: (prepared: PreparedBounceTrackWrite) => void;
    /** Forwarded to `bounceTrack`; see `BounceOptions.signal`. */
    signal?: AbortSignal;
    /** Forwarded to `bounceTrack`; see `BounceOptions.onCommitValidation`. */
    onCommitValidation?: (validation: HandlerCommitValidation) => void;
    /** Forwarded to `bounceTrack`; see `BounceOptions.withinOpenTransaction`. */
    withinOpenTransaction?: boolean;
};

function applyOptionalBounceInPlaceOptions(target: BounceOptions, options: BounceInPlaceOptions): void {
    if (options.recordUndoEntry !== undefined) {
        target.recordUndoEntry = options.recordUndoEntry;
    }
    if (options.transactionScope !== undefined) {
        target.transactionScope = options.transactionScope;
    }
    if (options.deferUndoEntry !== undefined) {
        target.deferUndoEntry = options.deferUndoEntry;
    }
    if (options.deferTrackWrite !== undefined) {
        target.deferTrackWrite = options.deferTrackWrite;
    }
    if (options.signal !== undefined) {
        target.signal = options.signal;
    }
    if (options.onCommitValidation !== undefined) {
        target.onCommitValidation = options.onCommitValidation;
    }
    if (options.withinOpenTransaction !== undefined) {
        target.withinOpenTransaction = options.withinOpenTransaction;
    }
}

export async function bounceInPlace(trackId: string, options?: BounceInPlaceOptions): Promise<boolean> {
    const bounceOptions: BounceOptions = {
        includeInserts: true,
        includeSends: false,
        includeAutomation: true,
        normalization: 'protection',
        tailHandling: 'auto',
        destination: 'replace',
    };
    if (options) {
        applyOptionalBounceInPlaceOptions(bounceOptions, options);
    }
    return bounceTrack(trackId, bounceOptions);
}
