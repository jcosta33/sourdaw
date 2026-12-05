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
};

function omitUndefinedOptions(options: BounceInPlaceOptions | undefined): Partial<BounceInPlaceOptions> {
    if (!options) {
        return {};
    }
    const entries: Array<[string, unknown]> = Object.entries(options);
    return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

export async function bounceInPlace(trackId: string, options?: BounceInPlaceOptions): Promise<boolean> {
    const bounceOptions: BounceOptions = {
        includeInserts: true,
        includeSends: false,
        includeAutomation: true,
        normalization: 'protection',
        tailHandling: 'auto',
        destination: 'replace',
        ...omitUndefinedOptions(options),
    };
    return bounceTrack(trackId, bounceOptions);
}
