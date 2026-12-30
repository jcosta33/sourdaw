export type SourceBpmStatus = 'unknown' | 'invalid' | undefined;

export const SOURCE_BPM_PROMPT = 'Enter a source BPM, 20 to 400';
/** The same ask in the words that fit on one line of the narrowest sidebar. */
export const SOURCE_BPM_RANGE_LINE = 'BPM must be 20 to 400';

export function getSourceBpmStatus(enabled: boolean, draft: string, bpm: number | undefined): SourceBpmStatus {
    if (!enabled || bpm !== undefined) {
        return undefined;
    }
    return draft ? 'invalid' : 'unknown';
}

export function sourceBpmMessage(status: SourceBpmStatus): string | undefined {
    if (status === 'unknown') {
        return 'Source BPM is unknown. Enter a BPM from 20 to 400, or turn off Sync for Raw.';
    }
    if (status === 'invalid') {
        return 'Source BPM is invalid. Enter a BPM from 20 to 400, or turn off Sync for Raw.';
    }
    return undefined;
}

/** What the player says of a source BPM it cannot use: an invalid draft always, a missing one once Sync needs it. */
export function describeSourceBpmProblem(
    status: SourceBpmStatus,
    draft: string,
    bpm: number | undefined
): string | undefined {
    if (status !== undefined) {
        return sourceBpmMessage(status);
    }
    if (draft !== '' && bpm === undefined) {
        return SOURCE_BPM_PROMPT;
    }
    return undefined;
}
