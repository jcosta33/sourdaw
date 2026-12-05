import { type ProjectContext } from '../../models/ProjectContext';

/** The tracks numeric "track N" references state, counting from the top of the project's track order. */
export function readNumericTrackPositionIds(text: string, context: ProjectContext): string[] {
    return [...text.matchAll(/\btracks?\s+(\d+)\b/giu)].flatMap((match) => {
        const id = context.tracks[Number(match[1]!) - 1]?.id;
        return id === undefined ? [] : [id];
    });
}
