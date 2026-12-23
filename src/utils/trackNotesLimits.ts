/**
 * The longest note a track holds. The set-notes handler refuses a longer one and the agent command
 * schema for track notes publishes it, so both read one definition.
 */
export const MAX_TRACK_NOTES_LENGTH = 2000;

/**
 * Counts Unicode code points in `notes` without allocating per character, matching JSON Schema's
 * `maxLength` semantics (each astral surrogate pair counts as one; lone surrogates count as one each).
 */
export function countTrackNotesCodePoints(notes: string): number {
    let count = 0;
    let index = 0;
    while (index < notes.length) {
        const codePoint = notes.codePointAt(index);
        index += codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
        count += 1;
    }
    return count;
}
