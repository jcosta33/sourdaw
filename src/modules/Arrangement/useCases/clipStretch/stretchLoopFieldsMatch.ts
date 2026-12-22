import { STRETCH_LOOP_KEYS, type StretchLoopFields } from './planStretchLoopFields';

/** Whether the clip holds every loop field the snapshot carries. */
export function stretchLoopFieldsMatch(clip: StretchLoopFields, expected: StretchLoopFields): boolean {
    return STRETCH_LOOP_KEYS.every((key) => expected[key] === undefined || Object.is(clip[key], expected[key]));
}
