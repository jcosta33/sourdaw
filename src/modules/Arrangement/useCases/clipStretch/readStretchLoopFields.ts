import { STRETCH_SOURCE_KEYS, type StretchLoopFields, type StretchSnapshotFields } from './planStretchLoopFields';

function readLoopAnchorFields(clip: StretchLoopFields, changed: StretchLoopFields): StretchSnapshotFields {
    const fields: StretchSnapshotFields = {};
    if (changed.loopLength !== undefined && clip.loopLength !== undefined) {
        fields.loopLength = clip.loopLength;
    }
    if (changed.loopOriginBeat !== undefined && clip.loopOriginBeat !== undefined) {
        fields.loopOriginBeat = clip.loopOriginBeat;
    }
    if (changed.audioLoopPassOriginBeat !== undefined) {
        fields.audioLoopPassOriginBeat = clip.audioLoopPassOriginBeat ?? null;
    }
    return fields;
}

function readCanonicalSourceFields(clip: StretchLoopFields, changed: StretchLoopFields): StretchSnapshotFields {
    const fields: StretchSnapshotFields = {};
    for (const key of STRETCH_SOURCE_KEYS) {
        if (changed[key] !== undefined) {
            fields[key] = clip[key] ?? null;
        }
    }
    return fields;
}

/** The clip's own values of the fields `changed` names, for the snapshot that puts them back. */
export function readStretchLoopFields(clip: StretchLoopFields, changed: StretchLoopFields): StretchSnapshotFields {
    return {
        ...readLoopAnchorFields(clip, changed),
        ...readCanonicalSourceFields(clip, changed),
    };
}
