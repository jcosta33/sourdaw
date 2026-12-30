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
};

export function SamplePlayerControls({
    sync,
    syncResult,
    onSyncChange,
    output,
    gain,
    onGainChange,
}: SamplePlayerControlsProps): ReactElement {
    const syncNoteId = useId();
    const level = Math.round(gain * 100);

    return (
        <>
            <div className="flex min-w-0 items-center gap-2.5">
                <LatchButton
                    size="sm"
                    className="shrink-0"
                    active={sync}
                    aria-pressed={sync}
                    aria-label="Sync to project tempo"
                    aria-describedby={syncNoteId}
                    title={SYNC_NOTE}
                    onClick={() => onSyncChange(!sync)}
                >
                    Sync
                </LatchButton>
                <span id={syncNoteId} className="sr-only">
                    {SYNC_NOTE}
                </span>
                <span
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
                    aria-valuetext={level === 0 ? 'Silent' : `${level}%`}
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
