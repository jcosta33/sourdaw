import { type ProjectContext } from '../../models/ProjectContext';

/** A complete integer position, or a list sharing one "tracks" prefix, without decimal prefixes. */
const NUMERIC_TRACK_POSITION_LIST =
    /\btracks?\s+(\d+(?!\.\d)\b(?:(?:\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)\d+(?!\.\d)\b)*)/giu;

/** The tracks numeric "track N" references state, counting from the top of the project's track order. */
export function readNumericTrackPositionIds(text: string, context: ProjectContext): string[] {
    return [...text.matchAll(NUMERIC_TRACK_POSITION_LIST)].flatMap((match) =>
        ((match[1] ?? '').match(/\d+/gu) ?? []).flatMap((number) => {
            const id = context.tracks[Number(number) - 1]?.id;
            return id === undefined ? [] : [id];
        })
    );
}
