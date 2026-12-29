import { holdsLoopAnchorBeat } from '#/utils/clipLoopOrigin';

import {
    STRETCH_LOOP_STATE_KEYS,
    type StretchLoopFields,
    type StretchSnapshotFields,
} from './planStretchLoopFields';

/**
 * Whether the clip holds every recorded stretch field: a length exactly, a
 * beat anchor within tolerance, and an explicit null only where the clip has
 * no field.
 */
export function stretchLoopFieldsMatch(clip: StretchLoopFields, expected: StretchSnapshotFields): boolean {
    return STRETCH_LOOP_STATE_KEYS.every((key) => {
        const recorded = expected[key];
        if (recorded === undefined) {
            return true;
        }
        if (recorded === null) {
            return clip[key] === undefined;
        }
        if (key === 'loopLength') {
            return Object.is(clip[key], recorded);
        }
        if (key === 'loopOriginBeat' || key === 'audioLoopPassOriginBeat') {
            return holdsLoopAnchorBeat(clip[key], recorded);
        }
        return Object.is(clip[key], recorded);
    });
}
