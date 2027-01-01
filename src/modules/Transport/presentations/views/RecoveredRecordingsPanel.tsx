import { type ReactElement, useEffect, useRef, useState } from 'react';

import { Button } from '#/components/ui/button';
import { focusLandmarkIfUnfocused } from '#/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    defaultRecoveredRecordingsStoreState,
    type RecoverableRecordingTakeItem,
    recoveredRecordingsStore,
} from '../../stores/recoveredRecordingsStore';
import { timeSignatureMapStore } from '../../stores/timeSignatureMapStore';
import { defaultTransportState, transportStore } from '../../stores/transportStore';
import { discardRecoveredRecordingTake } from '../../useCases/transportControls/discardRecoveredRecordingTake';
import { recoverCrashedRecording } from '../../useCases/transportControls/recoverCrashedRecording';
import { formatMusicalPosition } from '../../useCases/transportQueries/formatMusicalPosition';

const CLEARS_PROJECT_BAR_OFFSET = 10;

function formatDuration(seconds: number): string {
    const safeSeconds = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
    const minutes = Math.floor(safeSeconds / 60);
    const remainder = safeSeconds % 60;
    return `${String(minutes)}:${String(remainder).padStart(2, '0')}`;
}

function describeTrackLabel(take: RecoverableRecordingTakeItem, tracks: typeof defaultTrackState.tracks): string {
    const existing = tracks.find((track) => track.id === take.trackId && track.kind === 'audio');
    if (existing) {
        return existing.name;
    }
    return take.trackName ? `${take.trackName} (new track)` : 'Recovered Audio (new track)';
}

type RecoveredRecordingRowProps = {
    take: RecoverableRecordingTakeItem;
    trackLabel: string;
    positionLabel: string;
    durationLabel: string;
    busyTakeId: string | null;
    onRecover: (takeId: string) => Promise<void>;
    onDiscard: (takeId: string) => Promise<void>;
};

const RecoveredRecordingRow = ({
    take,
    trackLabel,
    positionLabel,
    durationLabel,
    busyTakeId,
    onRecover,
    onDiscard,
}: RecoveredRecordingRowProps): ReactElement => {
    const isBusy = busyTakeId === take.takeId;
    const anotherBusy = busyTakeId !== null && !isBusy;
    return (
        <li>
            <p className="break-words text-[13px] leading-[18px]">{trackLabel}</p>
            <p className="text-caption leading-[15px] text-text-secondary">
                {`${positionLabel} · ${durationLabel}`}
            </p>
            <div className="mt-2 flex gap-2">
                <Button
                    size="sm"
                    variant="default"
                    disabled={anotherBusy}
                    aria-disabled={isBusy}
                    onClick={() => {
                        if (busyTakeId === null) {
                            void onRecover(take.takeId);
                        }
                    }}
                >
                    {isBusy ? 'Recovering…' : 'Recover'}
                </Button>
                <Button
                    size="sm"
                    variant="ghost"
                    disabled={anotherBusy}
                    aria-disabled={isBusy}
                    onClick={() => {
                        if (busyTakeId === null) {
                            void onDiscard(take.takeId);
                        }
                    }}
                >
                    Discard
                </Button>
            </div>
        </li>
    );
};

type RecoveredRecordingsListProps = {
    takes: RecoverableRecordingTakeItem[];
    tracks: typeof defaultTrackState.tracks;
    meter: Parameters<typeof formatMusicalPosition>[0] extends infer T ? Omit<T, 'beat'> : never;
    busyTakeId: string | null;
    onRecover: (takeId: string) => Promise<void>;
    onDiscard: (takeId: string) => Promise<void>;
};

const RecoveredRecordingsList = ({
    takes,
    tracks,
    meter,
    busyTakeId,
    onRecover,
    onDiscard,
}: RecoveredRecordingsListProps): ReactElement => (
    <ul className="-mx-1 mt-3 flex max-h-64 flex-col gap-3 overflow-y-auto overscroll-contain px-1 py-0.5">
        {takes.map((take) => (
            <RecoveredRecordingRow
                key={take.takeId}
                take={take}
                trackLabel={describeTrackLabel(take, tracks)}
                positionLabel={formatMusicalPosition({
                    ...meter,
                    beat: Math.max(0, Number.isFinite(take.startBeat) ? take.startBeat : 0),
                })}
                durationLabel={formatDuration(take.durationSeconds)}
                busyTakeId={busyTakeId}
                onRecover={onRecover}
                onDiscard={onDiscard}
            />
        ))}
    </ul>
);

export const RecoveredRecordingsPanel = (): ReactElement | null => {
    const recoveredState = useStore(recoveredRecordingsStore, defaultRecoveredRecordingsStoreState);
    const hasTakes = recoveredState.takes.length > 0;
    const hadTakesRef = useRef(hasTakes);

    useEffect(() => {
        if (hadTakesRef.current && !hasTakes) {
            focusLandmarkIfUnfocused();
        }
        hadTakesRef.current = hasTakes;
    }, [hasTakes]);

    if (!hasTakes) {
        return null;
    }
    return <RecoveredRecordingsPanelContent takes={recoveredState.takes} />;
};

const RecoveredRecordingsPanelContent = ({ takes }: { takes: RecoverableRecordingTakeItem[] }): ReactElement => {
    const tracksState = useStore(trackStore, defaultTrackState);
    const transport = useStore(transportStore, defaultTransportState);
    const timeSignatureMap = useStore(timeSignatureMapStore, { changes: [] });
    const [open, setOpen] = useState(false);
    const [busyTakeId, setBusyTakeId] = useState<string | null>(null);
    const panelRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (document.activeElement === document.body) {
            panelRef.current?.focus();
        }
    }, [takes]);

    const handleRecover = async (takeId: string): Promise<void> => {
        setBusyTakeId(takeId);
        try {
            await recoverCrashedRecording(takeId);
        } catch (error: unknown) {
            notifyUser(
                `Could not recover the unfinished recording: ${error instanceof Error ? error.message : String(error)}`,
                'error'
            );
        } finally {
            setBusyTakeId(null);
        }
    };

    const handleDiscard = async (takeId: string): Promise<void> => {
        setBusyTakeId(takeId);
        try {
            const discarded = await discardRecoveredRecordingTake(takeId);
            if (!discarded) {
                notifyUser('This recording is currently in use by another tab and cannot be discarded.', 'warning');
            }
        } catch (error: unknown) {
            notifyUser(
                `Could not discard the unfinished recording: ${error instanceof Error ? error.message : String(error)}`,
                'error'
            );
        } finally {
            setBusyTakeId(null);
        }
    };

    const count = takes.length;
    const summary = count === 1 ? '1 unfinished recording' : `${String(count)} unfinished recordings`;
    const meter = {
        changes: timeSignatureMap.changes,
        defaultNumerator: transport.timeSignatureNumerator,
        defaultDenominator: transport.timeSignatureDenominator,
    };

    return (
        <div className="relative">
            <Popover open={open} onOpenChange={setOpen}>
                <PopoverTrigger asChild>
                    <Button aria-label={`${summary} — show details`} title={summary} size="bar">
                        {summary}
                    </Button>
                </PopoverTrigger>
                <PopoverContent
                    ref={panelRef}
                    align="start"
                    sideOffset={CLEARS_PROJECT_BAR_OFFSET}
                    aria-label="Unfinished recordings"
                    className="w-80 p-4"
                >
                    <p className="text-dense leading-4 text-text-secondary">
                        Captured before the last session closed. Recover as a muted clip or discard.
                    </p>
                    <RecoveredRecordingsList
                        takes={takes}
                        tracks={tracksState.tracks}
                        meter={meter}
                        busyTakeId={busyTakeId}
                        onRecover={handleRecover}
                        onDiscard={handleDiscard}
                    />
                </PopoverContent>
            </Popover>
        </div>
    );
};
