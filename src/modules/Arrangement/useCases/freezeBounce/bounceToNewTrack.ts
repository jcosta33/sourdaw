import { type HandlerCommitValidation } from '#/utils/handlerContract';

import { bounceTrack, type BounceOptions } from './bounceTrack';

type BounceToNewTrackOptions = {
    /** Forwarded to `bounceTrack`; see `BounceOptions.deferUndoEntry`. */
    deferUndoEntry?: (file: () => void) => void;
    /** Forwarded to `bounceTrack`; see `BounceOptions.signal`. */
    signal?: AbortSignal;
    /** Forwarded to `bounceTrack`; see `BounceOptions.onCommitValidation`. */
    onCommitValidation?: (validation: HandlerCommitValidation) => void;
};

export async function bounceToNewTrack(trackId: string, options?: BounceToNewTrackOptions): Promise<boolean> {
    const bounceOptions: BounceOptions = {
        includeInserts: true,
        includeSends: false,
        includeAutomation: true,
        normalization: 'protection',
        tailHandling: 'auto',
        destination: 'new-track',
    };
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
