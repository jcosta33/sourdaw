import { isRecord } from '#/utils/structuralEquality';

function projectReplayValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(projectReplayValue);
    }
    if (!isRecord(value)) {
        return value;
    }
    return Object.fromEntries(
        Object.entries(value)
            .filter(([key, entry]) => key !== 'selected' && entry !== undefined)
            .map(([key, entry]) => [key, projectReplayValue(entry)])
    );
}

/**
 * The captured ownership of a take or take lane for replay comparison.
 * Selection is live UI state, and absent optional fields carry no ownership.
 */
export function projectReplayFacets(value: unknown): unknown {
    return projectReplayValue(value);
}

export function projectTakeLaneSnapshots(lanes: readonly unknown[]): readonly unknown[] {
    return lanes.map((lane) => projectReplayFacets(lane));
}
