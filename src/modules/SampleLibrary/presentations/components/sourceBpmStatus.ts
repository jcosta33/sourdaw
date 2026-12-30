export type SourceBpmStatus = 'unknown' | 'invalid' | undefined;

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
