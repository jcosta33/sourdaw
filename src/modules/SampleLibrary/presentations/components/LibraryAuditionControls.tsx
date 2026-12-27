import { type ComponentProps, type ReactElement, useId } from 'react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Row, Stack } from '#/components/layout';

import { type SampleRecord } from '../../models/LibraryTypes';

import { AuditionOutputControl } from './AuditionOutputControl';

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
    auditionOutput: ComponentProps<typeof AuditionOutputControl>;
    gain: number;
    onGainChange: (gain: number) => void;
    candidate: Pick<SampleRecord, 'id' | 'displayName'> | undefined;
    syncToProjectTempo: boolean;
    sourceBpm: string;
    sourceBpmStatus: SourceBpmStatus;
    onSyncChange: (enabled: boolean) => void;
    onSourceBpmChange: (sampleId: string, draft: string) => void;
};

export const LibraryAuditionControls = ({
    candidate,
    auditionOutput,
    gain,
    onGainChange,
    syncToProjectTempo,
    sourceBpm,
    sourceBpmStatus,
    onSyncChange,
    onSourceBpmChange,
}: LibraryAuditionControlsProps): ReactElement | null => {
    const syncId = useId();
    const sourceBpmId = useId();
    const sourceBpmHelpId = useId();
    if (!candidate) {
        return null;
    }

    return (
        <Stack gap={0.5} shrink={false} className="px-2 pb-1 text-xs text-muted-foreground">
            <AuditionOutputControl {...auditionOutput} />
            <label className="flex items-center gap-1.5">
                Audition level
                <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={Math.round(gain * 100)}
                    aria-valuetext={gain === 0 ? 'Silent' : `${Math.round(gain * 100)}%`}
                    className="min-w-0 flex-1 accent-accent-cyan focus-visible:outline focus-visible:outline-1 focus-visible:outline-ring"
                    onChange={(event) => onGainChange(Number(event.currentTarget.value) / 100)}
                />
                <span aria-hidden="true">{gain === 0 ? 'Silent' : `${Math.round(gain * 100)}%`}</span>
            </label>
            <label className="flex items-center gap-1.5" htmlFor={syncId}>
                <DawCompactCheckbox
                    id={syncId}
                    checked={syncToProjectTempo}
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
