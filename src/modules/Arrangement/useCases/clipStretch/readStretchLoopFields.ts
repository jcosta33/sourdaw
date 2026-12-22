import { STRETCH_LOOP_KEYS, type StretchLoopFields } from './planStretchLoopFields';

/** The clip's own values of the fields `changed` names, for the snapshot that puts them back. */
export function readStretchLoopFields(clip: StretchLoopFields, changed: StretchLoopFields): StretchLoopFields {
    const fields: StretchLoopFields = {};
    for (const key of STRETCH_LOOP_KEYS) {
        const value = clip[key];
        if (changed[key] !== undefined && value !== undefined) {
            fields[key] = value;
        }
    }
    return fields;
}
