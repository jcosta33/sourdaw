import { type ComponentProps, type ReactElement, useId } from 'react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Slider } from '#/components/ui/slider';

import { AuditionOutputControl } from './AuditionOutputControl';

const SYNC_NOTE = 'Sync plays one pass from the next available bar and changes pitch with tempo.';

type SamplePlayerControlsProps = {
    sync: boolean;
    /** What Sync does to this sample, or what it still needs. */
    syncResult: string | undefined;
    onSyncChange: (enabled: boolean) => void;
    output: ComponentProps<typeof AuditionOutputControl>;
    gain: number;
    onGainChange: (gain: number) => void;
    /** The element that says why the source BPM cannot be used. */
    sourceBpmProblemId: string | undefined;
};

export function SamplePlayerControls({
    sync,
    syncResult,
    onSyncChange,
    output,
    gain,
    onGainChange,
    sourceBpmProblemId,
}: SamplePlayerControlsProps): ReactElement {
    const syncNoteId = useId();
    const syncResultId = useId();
    const syncDescriptionIds = [syncNoteId, syncResultId, sourceBpmProblemId].filter((id) => id !== undefined);
    const level = Math.round(gain * 100);
    let levelText = `${level}%`;
    if (level === 0) {
        levelText = 'Silent';
    }

    return (
        <>
            <div className="flex min-w-0 items-center gap-2.5">
                <LatchButton
                    size="sm"
                    className="shrink-0"
                    active={sync}
                    aria-pressed={sync}
                    aria-label="Sync to project tempo"
                    aria-describedby={syncDescriptionIds.join(' ')}
                    title={SYNC_NOTE}
                    onClick={() => onSyncChange(!sync)}
                >
                    Sync
                </LatchButton>
                <span id={syncNoteId} className="sr-only">
                    {SYNC_NOTE}
                </span>
                <span
                    id={syncResultId}
                    className="truncate text-[11px] leading-[14px] text-text-secondary tabular-nums"
                    title={syncResult}
                >
                    {syncResult}
                </span>
            </div>
            <div className="flex min-w-0 items-center gap-2.5">
                <AuditionOutputControl {...output} />
                <Slider
                    aria-label="Audition level"
                    aria-valuetext={levelText}
                    min={0}
                    max={100}
                    step={1}
                    value={[level]}
                    onValueChange={(values) => onGainChange((values[0] ?? level) / 100)}
                />
            </div>
        </>
    );
}
