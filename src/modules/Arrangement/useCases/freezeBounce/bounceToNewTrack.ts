import { type HandlerCommitValidation } from '#/utils/handlerContract';

import { bounceTrack, type BounceOptions } from './bounceTrack';

type BounceToNewTrackOptions = {
    /** Forwarded to `bounceTrack`; see `BounceOptions.deferUndoEntry`. */
    deferUndoEntry?: (file: () => void) => void;
    /** Forwarded to `bounceTrack`; see `BounceOptions.signal`. */
    signal?: AbortSignal;
    /** Forwarded to `bounceTrack`; see `BounceOptions.onCommitValidation`. */
    onCommitValidation?: (validation: HandlerCommitValidation) => void;
    /** Forwarded to `bounceTrack`; see `BounceOptions.withinOpenTransaction`. */
    withinOpenTransaction?: boolean;
};

function applyOptionalBounceToNewTrackOptions(target: BounceOptions, options: BounceToNewTrackOptions): void {
    if (options.deferUndoEntry !== undefined) {
        target.deferUndoEntry = options.deferUndoEntry;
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

export async function bounceToNewTrack(trackId: string, options?: BounceToNewTrackOptions): Promise<boolean> {
    const bounceOptions: BounceOptions = {
        includeInserts: true,
        includeSends: false,
        includeAutomation: true,
        normalization: 'protection',
        tailHandling: 'auto',
        destination: 'new-track',
    };
    if (options) {
        applyOptionalBounceToNewTrackOptions(bounceOptions, options);
    }
    return bounceTrack(trackId, bounceOptions);
}
