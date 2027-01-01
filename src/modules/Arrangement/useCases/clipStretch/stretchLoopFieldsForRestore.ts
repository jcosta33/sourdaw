import { holdsLoopAnchorBeat } from '#/utils/clipLoopOrigin';

import { type ClipStretchStateSnapshot } from '../../events/arrangementClipAppActions';

import { STRETCH_LOOP_STATE_KEYS, type StretchLoopFields, type StretchSnapshotFields } from './planStretchLoopFields';

type StretchFieldKey = (typeof STRETCH_LOOP_STATE_KEYS)[number];

function matchesRecordedField(key: StretchFieldKey, current: number | undefined, recorded: number | null): boolean {
    if (recorded === null) {
        return current === undefined;
    }
    if (key === 'loopLength') {
        return Object.is(current, recorded);
    }
    if (key === 'loopOriginBeat' || key === 'audioLoopPassOriginBeat') {
        return holdsLoopAnchorBeat(current, recorded);
    }
    return Object.is(current, recorded);
}

function alreadyHoldsField(current: number | undefined, replacement: number | null): boolean {
    return replacement === null ? current === undefined : Object.is(current, replacement);
}

function setSnapshotField(fields: StretchSnapshotFields, key: StretchFieldKey, value: number | null | undefined): void {
    if (value === undefined) {
        return;
    }
    if (key === 'loopLength' || key === 'loopOriginBeat') {
        if (value !== null) {
            fields[key] = value;
        }
        return;
    }
    fields[key] = value;
}

/** The recorded loop replacements whose current field still holds the recorded post-stretch value. */
export function stretchLoopFieldsForRestore(
    clip: StretchLoopFields,
    expected: ClipStretchStateSnapshot,
    replacement: ClipStretchStateSnapshot
): StretchSnapshotFields {
    const fields: StretchSnapshotFields = {};
    for (const key of STRETCH_LOOP_STATE_KEYS) {
        const recorded = expected[key];
        const next = replacement[key];
        if (recorded === undefined || next === undefined) {
            continue;
        }
        if (!matchesRecordedField(key, clip[key], recorded) || alreadyHoldsField(clip[key], next)) {
            continue;
        }
        setSnapshotField(fields, key, next);
    }
    return fields;
}
