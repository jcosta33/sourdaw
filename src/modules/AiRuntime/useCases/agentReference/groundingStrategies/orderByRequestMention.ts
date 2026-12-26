import { type ProjectContext } from '../../../models/ProjectContext';

import { escapeRegExp } from '../../../transformers/escapeRegExp';

/**
 * A grounded source set in the order the request names its members, never the order the provider
 * listed them: the set reading checks membership only, so the provider's order would otherwise
 * become the command's.
 */
export function orderByRequestMention(ids: unknown, prompt: string, context: ProjectContext): unknown {
    if (!Array.isArray(ids)) {
        return ids;
    }
    function firstMention(id: unknown): number {
        const track = context.tracks.find((candidate) => candidate.id === id);
        if (track === undefined) {
            return Number.POSITIVE_INFINITY;
        }
        const positions = [track.id, track.name]
            .map((reference) =>
                new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(reference)}(?![\\p{L}\\p{N}])`, 'iu').exec(prompt)
            )
            .flatMap((match) => (match === null ? [] : [match.index]));
        if (positions.length === 0) {
            return Number.POSITIVE_INFINITY;
        }
        return Math.min(...positions);
    }
    return ids.toSorted((left, right) => firstMention(left) - firstMention(right));
}
