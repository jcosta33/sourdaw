import { type ProjectContext } from '../../models/ProjectContext';

/** A complete integer position, or a list sharing one "tracks" prefix, without decimal prefixes. */
const NUMERIC_TRACK_POSITION_LIST =
    /\btracks?\s+(\d+(?!\.\d)\b(?:(?:\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)\d+(?!\.\d)\b)*)/giu;

/** Any numeric "track N" or "tracks N ..." syntax, whether or not the position resolves or is integral. */
const NUMERIC_TRACK_POSITION_SYNTAX = /\btracks?\s+\d+\b/iu;

/** Whether the text contains numeric track position syntax such as "track 99", "track 0", or "track 1.5". */
export function hasNumericTrackPositionSyntax(text: string): boolean {
    return NUMERIC_TRACK_POSITION_SYNTAX.test(text);
}

/** The tracks numeric "track N" references state, counting from the top of the project's track order. */
export function readNumericTrackPositionIds(text: string, context: ProjectContext): string[] {
    return [...text.matchAll(NUMERIC_TRACK_POSITION_LIST)].flatMap((match) =>
        ((match[1] ?? '').match(/\d+/gu) ?? []).flatMap((number) => {
            const id = context.tracks[Number(number) - 1]?.id;
            return id === undefined ? [] : [id];
        })
    );
}
