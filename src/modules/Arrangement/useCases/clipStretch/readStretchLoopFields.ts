import { type StretchLoopFields, type StretchSnapshotFields } from './planStretchLoopFields';

/** The clip's own values of the fields `changed` names, for the snapshot that puts them back. */
export function readStretchLoopFields(clip: StretchLoopFields, changed: StretchLoopFields): StretchSnapshotFields {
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
    if (changed.audioOffsetSeconds !== undefined) {
        fields.audioOffsetSeconds = clip.audioOffsetSeconds ?? null;
    }
    if (changed.audioUnwrappedOffsetSeconds !== undefined) {
        fields.audioUnwrappedOffsetSeconds = clip.audioUnwrappedOffsetSeconds ?? null;
    }
    if (changed.audioLoopStartSeconds !== undefined) {
        fields.audioLoopStartSeconds = clip.audioLoopStartSeconds ?? null;
    }
    if (changed.audioLoopPassEntrySeconds !== undefined) {
        fields.audioLoopPassEntrySeconds = clip.audioLoopPassEntrySeconds ?? null;
    }
    return fields;
}
