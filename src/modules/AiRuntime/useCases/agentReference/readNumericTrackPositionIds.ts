import { type ProjectContext } from '../../models/ProjectContext';

/**
 * Complete integer track position references without decimal prefixes or kind qualifiers:
 * `track 2` / `tracks 1 and 2` / `track #2`, unqualified `2nd track`, or standalone `#2`.
 */
const NUMERIC_TRACK_POSITION_REFERENCE =
    /\btracks?\s+(#?\d+(?!\.\d)\b(?:(?:\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)#?\d+(?!\.\d)\b)*)|\b(?:the\s+)?(\d+)(?:st|nd|rd|th)\s+tracks?\b|(?:^|[\s,(])(?<!\b(?:bars?|beats?|clips?|markers?|measures?|notes?|presets?|sections?|tracks?)\s)#(\d+)(?!\.\d)\b/giu;

/** The tracks numeric position references state, counting from the top of the project's track order. */
export function readNumericTrackPositionIds(text: string, context: ProjectContext): string[] {
    return [...text.matchAll(NUMERIC_TRACK_POSITION_REFERENCE)].flatMap((match) => {
        const numbers = match[1] !== undefined ? (match[1].match(/\d+/gu) ?? []) : [match[2] ?? match[3] ?? ''];
        return numbers.flatMap((number) => {
            if (number.length === 0) {
                return [];
            }
            const id = context.tracks[Number(number) - 1]?.id;
            return id === undefined ? [] : [id];
        });
    });
}
