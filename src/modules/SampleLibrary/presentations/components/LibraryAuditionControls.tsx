import { type ReactElement, useId } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Row, Stack } from '#/components/layout';

import { type SampleRecord } from '../../models/LibraryTypes';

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

type LibraryAuditionControlsProps = {
    candidate: Pick<SampleRecord, 'id' | 'displayName'> | undefined;
    syncToProjectTempo: boolean;
    sourceBpm: string;
    sourceBpmStatus: SourceBpmStatus;
    onSyncChange: (enabled: boolean) => void;
    onSourceBpmChange: (sampleId: string, draft: string) => void;
};

export const LibraryAuditionControls = ({
    candidate,
    syncToProjectTempo,
    sourceBpm,
    sourceBpmStatus,
    onSyncChange,
    onSourceBpmChange,
}: LibraryAuditionControlsProps): ReactElement | null => {
    const sourceBpmId = useId();
    const sourceBpmHelpId = useId();
    if (!candidate) {
        return null;
    }

    return (
        <Stack gap={0.5} shrink={false} className="px-2 pb-1 text-xs text-muted-foreground">
            <label className="flex items-center gap-1.5">
                <input
                    type="checkbox"
                    checked={syncToProjectTempo}
                    className="accent-accent-cyan"
                    onChange={(event) => onSyncChange(event.currentTarget.checked)}
                />
                Sync to project tempo
            </label>
            {syncToProjectTempo ? (
                <div>
                    <Row gap={1} align="center">
                        <label htmlFor={sourceBpmId}>Source BPM</label>
                        <DawCompactInput
                            key={candidate.id}
                            id={sourceBpmId}
                            type="number"
                            step="any"
                            inputMode="decimal"
                            size="micro"
                            className="w-20"
                            aria-describedby={sourceBpmHelpId}
                            value={sourceBpm}
                            onChange={(event) => onSourceBpmChange(candidate.id, event.currentTarget.value)}
                        />
                    </Row>
                    <p id={sourceBpmHelpId}>
                        {candidate.displayName}. {sourceBpmMessage(sourceBpmStatus) ?? 'Source BPM is set.'} Sync plays
                        one pass from the next available bar and changes pitch with tempo.
                    </p>
                </div>
            ) : null}
        </Stack>
    );
};
