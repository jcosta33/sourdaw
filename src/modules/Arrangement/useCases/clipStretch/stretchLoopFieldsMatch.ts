import { holdsLoopAnchorBeat } from '#/utils/clipLoopOrigin';

import { STRETCH_LOOP_STATE_KEYS, type StretchLoopFields } from './planStretchLoopFields';

/** Whether the clip holds every loop field the snapshot carries: the length exactly, an anchor as a beat. */
export function stretchLoopFieldsMatch(clip: StretchLoopFields, expected: StretchLoopFields): boolean {
    return STRETCH_LOOP_STATE_KEYS.every((key) => {
        const recorded = expected[key];
        if (recorded === undefined) {
            return true;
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
