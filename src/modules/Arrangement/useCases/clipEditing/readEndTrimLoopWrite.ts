import { type ClipLoopFieldsSnapshot } from '../../events/arrangementClipLoopFieldSnapshots';

/**
 * What a trim of the end does to a clip's loop fields. `played` is a fresh trim:
 * write out the loop the clip played, if it stores no length. `unchanged` leaves
 * them, as a history entry that recorded none expects. A recorded change
 * restores each field whose current value still holds that field's `from`,
 * independently of fields changed since the trim.
 */
export type ClipEndTrimLoopWrite =
    'played' | 'unchanged' | Readonly<{ from: ClipLoopFieldsSnapshot; to: ClipLoopFieldsSnapshot }>;

type EndTrimLoopWriteRequest = Readonly<{
    loopChange?: Readonly<{ from: ClipLoopFieldsSnapshot; to: ClipLoopFieldsSnapshot }>;
}>;

/**
 * The loop write a trim of the end request carries. A recorded change restores
 * its fields; a request without one writes the length the clip played unless
 * this is a recorded replay, which leaves the fields unchanged.
 */
export function readEndTrimLoopWrite(
    { loopChange }: EndTrimLoopWriteRequest,
    replaysRecordedHistory = false
): ClipEndTrimLoopWrite {
    if (replaysRecordedHistory && loopChange === undefined) {
        return 'unchanged';
    }
    return loopChange ?? 'played';
}
