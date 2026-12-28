import { holdsLoopAnchorBeat } from '#/utils/clipLoopOrigin';

import { type ClipStretchStateSnapshot } from '../../events/arrangementClipAppActions';

import { STRETCH_LOOP_KEYS, type StretchLoopFields } from './planStretchLoopFields';

function matchesRecordedField(
    key: (typeof STRETCH_LOOP_KEYS)[number],
    current: number | undefined,
    recorded: number
): boolean {
    return key === 'loopLength' ? Object.is(current, recorded) : holdsLoopAnchorBeat(current, recorded);
}

/** The recorded loop replacements whose current field still holds the recorded post-stretch value. */
export function stretchLoopFieldsForRestore(
    clip: StretchLoopFields,
    expected: ClipStretchStateSnapshot,
    replacement: ClipStretchStateSnapshot
): StretchLoopFields {
    const fields: StretchLoopFields = {};
    for (const key of STRETCH_LOOP_KEYS) {
        const recorded = expected[key];
        const next = replacement[key];
        if (recorded === undefined || next === undefined) {
            continue;
        }
        if (!matchesRecordedField(key, clip[key], recorded) || Object.is(clip[key], next)) {
            continue;
        }
        fields[key] = next;
    }
    return fields;
}
