import { type ReactElement, useEffect, useRef, useState } from 'react';

import { Circle, Eraser, Link2, Lock, Play, Plus, Redo2, Square, Undo2, Unlock, Unlink } from 'lucide-react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { LED } from '#/components/daw/LED';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { playheadPositionRef, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';
import { cn } from '#/utils/Styles/cn';

import {
    loopStationStore,
    type LoopSlot,
    type LoopSlotState,
    type LoopStationState,
} from '../../stores/loopStationStore';
import { getLaunchableTracks } from '../../useCases/getLaunchableTracks';
import { clearSlot } from '../../useCases/loopStation/clearSlot';
import { createSlot } from '../../useCases/loopStation/createSlot';
import { MAX_FIXED_LOOP_BARS, setFixedLoopLength } from '../../useCases/loopStation/setFixedLoopLength';
import { stopAllSlots } from '../../useCases/loopStation/stopAllSlots';
import { stopSlot } from '../../useCases/loopStation/stopSlot';
import { toggleArm } from '../../useCases/loopStation/toggleArm';
import { toggleSync } from '../../useCases/loopStation/toggleSync';
import { triggerSlot } from '../../useCases/loopStation/triggerSlot';
import { formatBarBeat, formatLoopProgress } from '../helpers/loopStationProgress';

const emptyLoopState: LoopStationState = {
    slots: [],
    sceneCount: 8,
    activeScene: 0,
    armed: false,
    syncToTransport: true,
    recordQuantization: 'bar',
    fixedLoopLengthBars: 0,
};

const SLOT_STATE_VARIANT: Record<LoopSlotState, 'cyan' | 'mint' | 'amber' | 'red'> = {
    empty: 'cyan',
    waiting: 'cyan',
    queuedRecord: 'amber',
    recording: 'red',
    queuedFinish: 'amber',
    finishing: 'amber',
    ready: 'mint',
    overdubbing: 'red',
    playing: 'mint',
    stopped: 'amber',
};

const SLOT_STATE_LABEL: Record<LoopSlotState, string> = {
    empty: 'Empty',
    waiting: 'Waiting',
    queuedRecord: 'Record queued',
    recording: 'Rec',
    queuedFinish: 'Finish queued',
    finishing: 'Finishing',
    ready: 'Ready',
    overdubbing: 'Dub',
    playing: 'Play',
    stopped: 'Stop',
};

const PENDING_RECORD_STATES = new Set<LoopSlotState>(['queuedRecord', 'queuedFinish', 'finishing']);
const FINISH_RECORD_STATES = new Set<LoopSlotState>(['recording', 'queuedFinish', 'overdubbing']);

function describeRecordButton(slot: LoopSlot, canStartCapture: boolean, row: number) {
    const { state, layers } = slot;
    const pending = PENDING_RECORD_STATES.has(state);
    const canFinish = FINISH_RECORD_STATES.has(state);
    if (state === 'ready' || !(canStartCapture || pending || canFinish || state === 'waiting' || layers.length > 0)) {
        return null;
    }
    return {
        pending,
        label: `${canFinish ? 'Finish' : 'Record or overdub'} slot ${row + 1}`,
        filled: canFinish,
    };
}

function getSlotBackgroundClass(state: LoopSlotState): string {
    if (state === 'recording' || state === 'queuedFinish' || state === 'overdubbing') {
        return 'bg-[var(--color-state-record)]/15';
    }
    if (state === 'playing') {
        return 'bg-[var(--color-accent-mint)]/10';
    }
    return 'bg-surface-inset';
}

function isUndoDisabled(slot: LoopSlot): boolean {
    return (
        slot.overdubHistory === 'pending' ||
        slot.overdubHistory === 'redo' ||
        slot.layers.length === 0 ||
        (slot.layers.at(-1)?.mixedOverdub === true && slot.overdubHistory !== 'undo')
    );
}

type TrackRef = { id: string; name: string; color: string | null; canStartCapture: boolean };

function toTrackRef(track: {
    id: string;
    name: string;
    kind: string;
    armed: boolean;
    color?: string | null;
}): TrackRef {
    return {
        id: track.id,
        name: track.name,
        color: track.color ?? null,
        canStartCapture: track.kind === 'audio' && track.armed,
    };
}

function getSlot(slots: LoopSlot[], trackId: string, row: number): LoopSlot | undefined {
    return slots.find((slot) => slot.trackId === trackId && slot.row === row);
}

type LoopSlotProgressReadoutProps = {
    slot: LoopSlot;
    numerator: number;
    discretePlayheadPosition: number;
};

/**
 * Isolates the per-frame ticking progress readout from the rest of the cell
 * (F10). The grid can hold many occupied cells; previously the parent lifted
 * the ticking playhead position into React state and passed it down as
 * `positionBeats` on every cell, which made each cell's element depend on a
 * value that changes every animation frame — invalidating that reactive
 * scope and re-invoking the whole cell body (including its five `Button`s)
 * once per frame, for every occupied cell, active or not.
 *
 * This leaf instead reads the non-reactive `playheadPositionRef` directly via
 * its own rAF loop (mirroring `PlayheadDisplay`, the existing pattern in this
 * codebase for exactly this problem) and writes the formatted text straight
 * to its own DOM node, so ticking never touches React state or the parent
 * cell's props. `isActive` is derived from this slot's own state, not a
 * panel-wide flag — only a slot that is itself playing/recording/overdubbing
 * ticks every frame; every other occupied cell only recomputes when
 * `discretePlayheadPosition` changes (start/stop/seek), so per-frame work
 * scales with active slots, not with grid size.
 */
const LoopSlotProgressReadout = ({
    slot,
    numerator,
    discretePlayheadPosition,
}: LoopSlotProgressReadoutProps): ReactElement => {
    const progressRef = useRef<HTMLSpanElement>(null);
    const isActive = slot.state === 'playing' || slot.state === 'recording' || slot.state === 'overdubbing';

    useEffect(() => {
        const updateOnce = (): void => {
            const text = formatLoopProgress(slot, playheadPositionRef.current, numerator);
            if (progressRef.current) {
                progressRef.current.textContent = text;
            }
        };
        updateOnce();
        if (!isActive) {
            return undefined;
        }
        let raf = 0;
        const tick = (): void => {
            updateOnce();
            raf = window.requestAnimationFrame(tick);
        };
        raf = window.requestAnimationFrame(tick);
        return () => window.cancelAnimationFrame(raf);
    }, [slot, numerator, isActive, discretePlayheadPosition]);

    return (
        <span
            ref={progressRef}
            data-testid="loop-slot-progress"
            className="ml-auto font-mono text-[9px] text-muted-foreground tabular-nums"
        >
            {formatLoopProgress(slot, discretePlayheadPosition, numerator)}
        </span>
    );
};

function OverdubFeedbackControl({
    feedback,
    label,
    onChange,
}: {
    feedback: number;
    label: string;
    onChange: (feedback: number) => void;
}): ReactElement {
    return (
        <label className="ml-auto flex items-center gap-0.5 text-[9px] text-muted-foreground">
            <span>Feedback</span>
            <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={feedback}
                aria-label={label}
                aria-valuetext={`${feedback}%`}
                className="w-8 accent-[var(--color-accent-mint)]"
                onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
            />
            <span aria-hidden="true" className="w-6 text-right tabular-nums">
                {feedback}%
            </span>
        </label>
    );
}

type LoopStationSlotCellProps = {
    trackId: string;
    trackName: string;
    canStartCapture: boolean;
    row: number;
    slot: LoopSlot | undefined;
    numerator: number;
    discretePlayheadPosition: number;
};

const LoopStationSlotCell = ({
    trackId,
    trackName,
    canStartCapture,
    row,
    slot,
    numerator,
    discretePlayheadPosition,
}: LoopStationSlotCellProps): ReactElement => {
    const [draft, setDraft] = useState<{ slotId: string; feedback: number }>();
    if (!slot) {
        return (
            <Row
                justify="center"
                className="h-14 border-b border-r border-border-hairline bg-black/10 transition-colors hover:bg-white/[0.04]"
            >
                <Button
                    variant="ghost"
                    size="icon-xs"
                    className="size-5 opacity-40 hover:opacity-100"
                    aria-label={`Create loop slot row ${row + 1}`}
                    onClick={() => createSlot(trackId, row, row)}
                >
                    <Plus className="size-2.5" />
                </Button>
            </Row>
        );
    }

    const variant = SLOT_STATE_VARIANT[slot.state];
    const stateLabel = SLOT_STATE_LABEL[slot.state];
    const hasContent = slot.layers.length > 0 || slot.state !== 'empty';
    const recordButton = describeRecordButton(slot, canStartCapture, row);
    const feedback = draft?.slotId === slot.id ? draft.feedback : 100;

    return (
        <div
            className={cn(
                'flex h-14 flex-col gap-1 border-b border-r border-border-hairline px-1.5 py-1 transition-colors',
                getSlotBackgroundClass(slot.state)
            )}
        >
            <Row gap={1}>
                <LED on={hasContent} variant={variant} size="sm" />
                <span role="status" className="text-[9px] font-semibold uppercase tracking-wider text-text-secondary">
                    {stateLabel}
                </span>
                {slot.layers.length > 0 ? (
                    <OverdubFeedbackControl
                        feedback={feedback}
                        label={`Overdub feedback for ${trackName}, slot ${row + 1}`}
                        onChange={(value) => setDraft({ slotId: slot.id, feedback: value })}
                    />
                ) : null}
                <span className="ml-auto font-mono text-[9px] text-muted-foreground tabular-nums">
                    {slot.layers.length}L
                </span>
            </Row>
            <Row gap={0.5}>
                {recordButton ? (
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        className="size-5"
                        aria-label={recordButton.label}
                        disabled={recordButton.pending}
                        onClick={() => {
                            const payload =
                                slot.state === 'playing' ? { slotId: slot.id, feedback } : { slotId: slot.id };
                            void executeUserAppAction({ type: 'toggleLoopRecord', payload }).catch((error: unknown) =>
                                logger.error(new Error('Loop Station Record action failed', { cause: error }))
                            );
                        }}
                    >
                        <Circle
                            className={cn(
                                'size-2.5',
                                recordButton.filled
                                    ? 'fill-[var(--color-state-record)] text-[var(--color-state-record)]'
                                    : 'text-text-primary'
                            )}
                        />
                    </Button>
                ) : null}
                <Button
                    variant="ghost"
                    size="icon-xs"
                    className="size-5"
                    aria-label={`Play slot ${row + 1}`}
                    disabled={slot.layers.length === 0}
                    onClick={() => triggerSlot(slot.id)}
                >
                    <Play
                        className={cn(
                            'size-2.5',
                            slot.state === 'playing'
                                ? 'fill-[var(--color-accent-mint)] text-[var(--color-accent-mint)]'
                                : ''
                        )}
                    />
                </Button>
                <Button
                    variant="ghost"
                    size="icon-xs"
                    className="size-5"
                    aria-label={`Stop slot ${row + 1}`}
                    onClick={() => stopSlot(slot.id)}
                >
                    <Square className="size-2.5" />
                </Button>
                <Button
                    variant="ghost"
                    size="icon-xs"
                    className="size-5"
                    aria-label={`Undo last layer on slot ${row + 1}`}
                    disabled={isUndoDisabled(slot)}
                    onClick={() => {
                        void executeUserAppAction(
                            { type: 'toggleLoopRecord', payload: { slotId: slot.id, direction: 'undo' } },
                            { skipMacroRecording: true }
                        ).catch((error: unknown) =>
                            logger.error(new Error('Loop Station Undo failed', { cause: error }))
                        );
                    }}
                >
                    <Undo2 aria-hidden="true" className="size-2.5" />
                </Button>
                <Button
                    variant="ghost"
                    size="icon-xs"
                    className="size-5"
                    aria-label={`Redo last layer on slot ${row + 1}`}
                    disabled={slot.overdubHistory !== 'redo'}
                    onClick={() => {
                        void executeUserAppAction(
                            { type: 'toggleLoopRecord', payload: { slotId: slot.id, direction: 'redo' } },
                            { skipMacroRecording: true }
                        ).catch((error: unknown) =>
                            logger.error(new Error('Loop Station Redo failed', { cause: error }))
                        );
                    }}
                >
                    <Redo2 aria-hidden="true" className="size-2.5" />
                </Button>
                <Button
                    variant="ghost"
                    size="icon-xs"
                    className="size-5"
                    aria-label={`Clear slot ${row + 1}`}
                    onClick={() => clearSlot(slot.id)}
                >
                    <Eraser className="size-2.5" />
                </Button>
                <LoopSlotProgressReadout
                    slot={slot}
                    numerator={numerator}
                    discretePlayheadPosition={discretePlayheadPosition}
                />
            </Row>
        </div>
    );
};

export const LoopStationPanel = (): ReactElement => {
    const loopState = useStore(loopStationStore, emptyLoopState);
    const trackState = useStore(trackStore, defaultTrackState);
    const transport = useStore(transportStore, defaultTransportState);
    const tracks: TrackRef[] = getLaunchableTracks(trackState.tracks).map(toTrackRef);
    const rowCount = Math.max(8, loopState.sceneCount);

    // Whether *any* slot is active, purely to gate the header's own "Bar X.X"
    // ticking below (F10). Each cell's own progress readout derives its
    // activity from its own slot's state instead of this panel-wide flag, so
    // per-frame ticking is bounded by how many slots are actually active, not
    // by grid size.
    const isActive = loopState.slots.some(
        (slot) => slot.state === 'playing' || slot.state === 'recording' || slot.state === 'overdubbing'
    );
    const discretePlayheadPosition = transport.playheadPosition;

    // Drives only the header's "Bar X.X" readout below. Per-cell progress
    // reads `playheadPositionRef` directly via its own isolated rAF loop
    // (`LoopSlotProgressReadout`) instead of subscribing to this state, so a
    // tick here no longer invalidates every cell's props on every frame.
    const [tickPosition, setTickPosition] = useState(0);

    useEffect(() => {
        if (!isActive) {
            setTickPosition(discretePlayheadPosition);
            return undefined;
        }
        let raf = 0;
        const tick = (): void => {
            setTickPosition(playheadPositionRef.current);
            raf = window.requestAnimationFrame(tick);
        };
        raf = window.requestAnimationFrame(tick);
        return () => window.cancelAnimationFrame(raf);
    }, [isActive, discretePlayheadPosition]);

    const fixedLoopLengthBars = loopState.fixedLoopLengthBars;
    const [fixedInput, setFixedInput] = useState<string>(String(fixedLoopLengthBars));

    useEffect(() => {
        setFixedInput(String(fixedLoopLengthBars));
    }, [fixedLoopLengthBars]);

    const commitFixedLoopLength = (input: HTMLInputElement): void => {
        setFixedInput(String(setFixedLoopLength(input.valueAsNumber)));
    };

    const syncIndicator = loopState.syncToTransport
        ? `Bar ${formatBarBeat(tickPosition, transport.timeSignatureNumerator)}`
        : 'Free';

    return (
        <DawPanelSurface role="region" aria-label="Loop station">
            <DawHeaderBand
                className="shrink-0"
                title="Loop Station"
                titleClassName="text-[11px] font-semibold text-foreground uppercase tracking-wider"
                actions={
                    <Row gap={1}>
                        <span
                            className={cn(
                                'font-mono text-[10px] tabular-nums',
                                loopState.syncToTransport ? 'text-[var(--color-accent-mint)]' : 'text-muted-foreground'
                            )}
                            aria-live="polite"
                        >
                            {syncIndicator}
                        </span>
                        <Button
                            variant={loopState.syncToTransport ? 'secondary' : 'ghost'}
                            size="xs"
                            aria-label={
                                loopState.syncToTransport ? 'Disable sync to transport' : 'Enable sync to transport'
                            }
                            onClick={toggleSync}
                        >
                            {loopState.syncToTransport ? <Link2 className="size-3" /> : <Unlink className="size-3" />}
                            <span className="ml-1">Sync</span>
                        </Button>
                        <Button
                            variant={loopState.armed ? 'secondary' : 'ghost'}
                            size="xs"
                            className={loopState.armed ? 'text-[var(--color-state-record)]' : ''}
                            aria-label={loopState.armed ? 'Disarm loop station' : 'Arm loop station'}
                            onClick={toggleArm}
                        >
                            {loopState.armed ? <Unlock className="size-3" /> : <Lock className="size-3" />}
                            <span className="ml-1">Arm</span>
                        </Button>
                        <Row as="label" gap={1} className="text-[10px] text-muted-foreground">
                            <span>Length (bars)</span>
                            <Input
                                type="number"
                                min={0}
                                max={MAX_FIXED_LOOP_BARS}
                                step={1}
                                value={fixedInput}
                                onChange={(event) => setFixedInput(event.target.value)}
                                onBlur={(event) => commitFixedLoopLength(event.currentTarget)}
                                onKeyDown={(event) => {
                                    if (event.nativeEvent.isComposing) {
                                        return;
                                    }
                                    if (event.key === 'Enter') {
                                        commitFixedLoopLength(event.currentTarget);
                                    }
                                }}
                                className="h-6 w-14 px-1 text-[10px]"
                                aria-label="Fixed loop length in bars (0 = manual)"
                            />
                        </Row>
                        <Button variant="ghost" size="xs" aria-label="Stop all loops" onClick={stopAllSlots}>
                            <Square className="size-3" />
                            <span className="ml-1">Stop all</span>
                        </Button>
                    </Row>
                }
            />

            {tracks.length === 0 ? (
                <Row justify="center" grow className="p-6">
                    <DawEmptyState
                        title="No tracks to loop"
                        description="Add a track to start recording loop station slots."
                        className="max-w-sm"
                    />
                </Row>
            ) : (
                <div className="flex-1 overflow-auto">
                    <Row align="stretch" className="min-w-max" role="grid" aria-label="Loop slots">
                        <Stack shrink={false} className="w-16 border-r border-border-hairline bg-black/20">
                            <Row
                                justify="center"
                                className="h-6 border-b border-border-hairline text-[9px] uppercase tracking-wider text-muted-foreground"
                            >
                                Slot
                            </Row>
                            {Array.from({ length: rowCount }, (_, row) => (
                                <Row
                                    justify="center"
                                    className="h-14 border-b border-border-hairline text-[10px] font-mono text-muted-foreground"
                                    key={row}
                                >
                                    {row + 1}
                                </Row>
                            ))}
                        </Stack>

                        {tracks.map((track) => (
                            <Stack shrink={false} className="w-44" key={track.id}>
                                <Row
                                    className="h-6 border-b border-r border-border-hairline px-2 text-[10px] font-medium text-foreground"
                                    style={{
                                        borderLeft:
                                            track.color !== null && track.color !== undefined
                                                ? `2px solid ${track.color}`
                                                : undefined,
                                    }}
                                    title={track.name}
                                >
                                    <span className="truncate">{track.name}</span>
                                </Row>
                                {Array.from({ length: rowCount }, (_, row) => (
                                    <LoopStationSlotCell
                                        key={row}
                                        trackId={track.id}
                                        trackName={track.name}
                                        canStartCapture={track.canStartCapture}
                                        row={row}
                                        slot={getSlot(loopState.slots, track.id, row)}
                                        numerator={transport.timeSignatureNumerator}
                                        discretePlayheadPosition={discretePlayheadPosition}
                                    />
                                ))}
                            </Stack>
                        ))}
                    </Row>
                </div>
            )}
        </DawPanelSurface>
    );
};
