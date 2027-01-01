import { type KeyboardEvent, type MouseEvent, type ReactElement, useEffect, useRef, useState } from 'react';

import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import { selectTrack } from '#/modules/Arrangement/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeUserAppAction, trackPendingForwardCommit } from '#/modules/Command/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { setMasterGain, defaultTransportState } from '#/modules/Transport/useCases';
import { FADER_MAX_GAIN, formatGainDb } from '#/utils/audioLevelLaw';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { handleRovingRowKeyDown } from '#/utils/UI/rovingRowKeyboard';
import { withMinusSign } from '#/utils/withMinusSign';

import { type Track } from '../../../models/TrackViewTypes';
import { useChannelStripActions } from '../../hooks/useChannelStripActions';

import { ArmRow, MuteToggle } from './expandedChannelStrip/ChannelStripToggles';
import { useStripMenu } from './expandedChannelStrip/useStripMenu';
import { MasterGainControl } from './MasterGainControl';
import { MasterStripMenu } from './MasterStripMenu';
import { MixerLevelReadout } from './MixerLevelReadout';
import { useStripFocusOnRemoval } from './useStripFocusOnRemoval';

type MasterChannelStripProps = {
    /** The master's track row; the strip selects and mutes it. Absent until a project has one. */
    track?: Track;
    isSelected?: boolean;
    /** Whether this strip is the mixer grid's single Tab stop. */
    isTabStop?: boolean;
    /** The other strips are narrow, and keep an Arm row that this fader has to match. */
    narrow?: boolean;
};

type MasterChannelSurfaceProps = MasterChannelStripProps & {
    displayGain: number;
    onChange: (value: number, isTransient?: boolean) => void;
    onEnterValue: (value: number) => void;
    onResetToDefault: () => void;
    onCopyValue: () => void;
    onPasteValue: () => void;
    onInvalidatePendingValue: () => void;
};

type ProjectTransitionAuthority = ReturnType<typeof captureProjectTransitionAuthority>;

type PendingMasterGainCommit = {
    expectedPercent?: number;
    targetPercent: number;
    committed: boolean;
};

type MasterGainEntry = {
    authority: ProjectTransitionAuthority;
    expectedPercent: number;
    predecessors: PendingMasterGainCommit[];
};

type MasterGainCopyObservation = {
    authority: ProjectTransitionAuthority;
    predecessorsSettled: Promise<void> | null;
    percent: number;
};

function useMasterGainCommitQueue() {
    const pending = useRef<PendingMasterGainCommit[]>([]);
    const queue = useRef<Promise<void>>(Promise.resolve());
    const inFlightRef = useRef(false);
    const mounted = useRef(false);
    const latestIntent = useRef(0);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            pending.current = [];
        };
    }, []);
    const captureEntry = (): MasterGainEntry | null => {
        const expectedPercent = transportStore.value?.masterGain;
        if (expectedPercent === undefined) {
            return null;
        }
        const authority = captureProjectTransitionAuthority();
        const intent = ++latestIntent.current;
        return {
            authority: {
                ...authority,
                isCurrent: () => mounted.current && latestIntent.current === intent && authority.isCurrent(),
            },
            expectedPercent,
            predecessors: pending.current.filter((commit) => !commit.committed),
        };
    };
    const captureCopyObservation = (): MasterGainCopyObservation | null => {
        const percent = transportStore.value?.masterGain;
        if (percent === undefined) {
            return null;
        }
        const authority = captureProjectTransitionAuthority();
        const intent = latestIntent.current;
        return {
            authority: {
                ...authority,
                isCurrent: () => mounted.current && latestIntent.current === intent && authority.isCurrent(),
            },
            predecessorsSettled: pending.current.length > 0 ? queue.current : null,
            percent,
        };
    };
    const enqueue = (value: number, commit: (record: PendingMasterGainCommit) => Promise<void>): void => {
        const record: PendingMasterGainCommit = { targetPercent: value * 100, committed: false };
        const idle = !inFlightRef.current;
        inFlightRef.current = true;
        pending.current.push(record);
        const run = idle ? commit(record) : queue.current.then(() => commit(record));
        const settled = trackPendingForwardCommit(
            run.finally(() => {
                pending.current = pending.current.filter((candidate) => candidate !== record);
                if (queue.current === settled) {
                    inFlightRef.current = false;
                }
            })
        );
        queue.current = settled;
    };
    const invalidateIntent = (): void => {
        latestIntent.current += 1;
    };
    return { captureEntry, captureCopyObservation, enqueue, invalidateIntent };
}

function resolveEntryExpectedPercent(entry: MasterGainEntry): number | null {
    // Only the captured queue's own committed writes may advance this entry's CAS.
    let expectedPercent = entry.expectedPercent;
    for (const predecessor of entry.predecessors) {
        if (!predecessor.committed) {
            continue;
        }
        if (predecessor.expectedPercent !== expectedPercent) {
            return null;
        }
        expectedPercent = predecessor.targetPercent;
    }
    return expectedPercent;
}

function restoreEngineFromProjectTruth(): void {
    const storeMasterGain = transportStore.value?.masterGain;
    if (storeMasterGain === undefined) {
        return;
    }
    setMasterGain(storeMasterGain, true);
}

async function dispatchMasterGainAction(
    action: AppAction,
    record: PendingMasterGainCommit,
    coalesceWithPrevious?: boolean,
    entry?: MasterGainEntry
): Promise<void> {
    const onCommitted = (): void => {
        // A later effect failure cannot undo this witness; a resolved refusal cannot supply it.
        record.committed = true;
    };
    // Command rechecks this authority after waiting for snapshot ownership.
    if (entry) {
        await executeUserAppAction(action, {
            coalesceWithPrevious: coalesceWithPrevious === true,
            shouldExecute: entry.authority.isCurrent,
            onCommitted,
        });
        return;
    }
    if (coalesceWithPrevious) {
        await executeUserAppAction(action, { coalesceWithPrevious: true, onCommitted });
        return;
    }
    await executeUserAppAction(action, { onCommitted });
}

async function dispatchCurrentMasterGainAction(
    value: number,
    coalesceWithPrevious: boolean,
    record: PendingMasterGainCommit,
    entry?: MasterGainEntry
): Promise<AppAction | null> {
    if (entry && !entry.authority.isCurrent()) {
        return null;
    }
    const expectedPercent = entry ? resolveEntryExpectedPercent(entry) : transportStore.value?.masterGain;
    if (expectedPercent === undefined || expectedPercent === null) {
        return null;
    }
    const action: AppAction = { type: 'setMasterGain', payload: { gain: value, expectedPercent } };
    record.expectedPercent = expectedPercent;
    await dispatchMasterGainAction(action, record, coalesceWithPrevious, entry);
    return action;
}

type MasterGainSettlementOptions = {
    wasGestureSettle: boolean;
    allowPriorCoalesce: boolean;
    entry?: MasterGainEntry;
};

function consumeRecordedGrooveWindow(
    stamp: { current: number | null },
    { wasGestureSettle, allowPriorCoalesce }: MasterGainSettlementOptions
): boolean {
    if (!allowPriorCoalesce) {
        stamp.current = null;
        return false;
    }
    const recordedAt = stamp.current;
    if (wasGestureSettle || recordedAt === null || performance.now() - recordedAt > 500) {
        return false;
    }
    stamp.current = null;
    return true;
}

function useMasterGainInteractionState() {
    return {
        gestureGain: useState<number | null>(null),
        gestureToken: useRef(0),
        gestureOpen: useRef(false),
        displayedValue: useRef<number | null>(null),
        commitQueue: useMasterGainCommitQueue(),
        lastGrooveSettleTime: useRef<number | null>(null),
    };
}

type MasterGainInteractionState = ReturnType<typeof useMasterGainInteractionState>;
type MasterGainCommitQueue = ReturnType<typeof useMasterGainCommitQueue>;

function enqueueDiscreteMasterGain(
    state: MasterGainInteractionState,
    value: number,
    entry: MasterGainEntry,
    settleContinuation: (token: number) => void
): void {
    state.gestureOpen.current = false;
    state.lastGrooveSettleTime.current = null;
    state.gestureToken.current += 1;
    const token = state.gestureToken.current;
    state.commitQueue.enqueue(value, async (record) => {
        try {
            await dispatchCurrentMasterGainAction(value, false, record, entry);
        } catch (error) {
            logger.error(new Error('Master channel strip commit failed for action: setMasterGain', { cause: error }));
        } finally {
            settleContinuation(token);
        }
    });
}

function createMasterGainCommitHandlers(state: MasterGainInteractionState) {
    const [, setGestureGain] = state.gestureGain;
    const { gestureToken, displayedValue, commitQueue, lastGrooveSettleTime } = state;

    const settleContinuation = (token: number): void => {
        if (gestureToken.current === token) {
            restoreEngineFromProjectTruth();
            setGestureGain(null);
            displayedValue.current = null;
            return;
        }
        if (displayedValue.current !== null) {
            setMasterGain(displayedValue.current * 100, true);
        }
    };

    const commitMasterGain = async (
        value: number,
        token: number,
        record: PendingMasterGainCommit,
        options: MasterGainSettlementOptions
    ): Promise<void> => {
        const coalesceWithPrevious = consumeRecordedGrooveWindow(lastGrooveSettleTime, options);
        try {
            const action = await dispatchCurrentMasterGainAction(value, coalesceWithPrevious, record, options.entry);
            const stackTop = undoHistoryStore.value?.past.at(-1);
            if (action && options.wasGestureSettle && stackTop?.kind === 'action' && stackTop.action === action) {
                lastGrooveSettleTime.current = performance.now();
            }
        } catch (error) {
            logger.error(new Error('Master channel strip commit failed for action: setMasterGain', { cause: error }));
        } finally {
            settleContinuation(token);
        }
    };

    const settleMasterGain = (value: number, options: MasterGainSettlementOptions): void => {
        gestureToken.current += 1;
        const token = gestureToken.current;
        displayedValue.current = value;
        setGestureGain(value);
        setMasterGain(value * 100, true);
        commitQueue.enqueue(value, (record) => commitMasterGain(value, token, record, options));
    };

    const commitPastedGain = (value: number, entry: MasterGainEntry): void => {
        enqueueDiscreteMasterGain(state, value, entry, settleContinuation);
    };
    return { settleMasterGain, commitPastedGain };
}

function createMasterGainControlHandlers(
    state: MasterGainInteractionState,
    commits: ReturnType<typeof createMasterGainCommitHandlers>
) {
    const [, setGestureGain] = state.gestureGain;
    const { gestureToken, gestureOpen, displayedValue, commitQueue, lastGrooveSettleTime } = state;
    const { settleMasterGain } = commits;

    const handleFaderChange = (value: number, isTransient?: boolean): void => {
        commitQueue.invalidateIntent();
        if (isTransient === true) {
            if (!gestureOpen.current) {
                gestureToken.current += 1;
            }
            gestureOpen.current = true;
            displayedValue.current = value;
            setGestureGain(value);
            setMasterGain(value * 100, true);
            return;
        }
        const wasOpen = gestureOpen.current;
        gestureOpen.current = false;
        settleMasterGain(value, { wasGestureSettle: wasOpen, allowPriorCoalesce: true });
    };
    const enterGain = (value: number): void => {
        const entry = commitQueue.captureEntry();
        if (!entry) {
            return;
        }
        gestureOpen.current = false;
        lastGrooveSettleTime.current = null;
        settleMasterGain(value, { wasGestureSettle: false, allowPriorCoalesce: false, entry });
    };
    const resetMasterGainFromMenu = (): void => {
        commitQueue.invalidateIntent();
        gestureOpen.current = false;
        lastGrooveSettleTime.current = null;
        settleMasterGain(defaultTransportState.masterGain / 100, {
            wasGestureSettle: false,
            allowPriorCoalesce: false,
        });
    };
    const invalidatePendingMasterGain = (): void => commitQueue.invalidateIntent();
    return { handleFaderChange, enterGain, resetMasterGainFromMenu, invalidatePendingMasterGain };
}

function createMasterGainClipboardActions(
    commitQueue: MasterGainCommitQueue,
    commitPastedGain: (value: number, entry: MasterGainEntry) => void
) {
    const copyMasterGain = (): void => {
        const observation = commitQueue.captureCopyObservation();
        if (!observation || !observation.authority.isCurrent()) {
            return;
        }
        let failed = false;
        const fail = (): void => {
            if (!failed && observation.authority.isCurrent()) {
                failed = true;
                notifyUser('Could not copy master gain to the clipboard.', 'error');
            }
        };
        try {
            if (!observation.predecessorsSettled) {
                if (!navigator.clipboard?.writeText) {
                    fail();
                    return;
                }
                void navigator.clipboard.writeText(`gain:${String(observation.percent / 100)}`).catch(fail);
                return;
            }
            if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
                fail();
                return;
            }
            const payload = observation.predecessorsSettled.then(() => {
                const percent = transportStore.value?.masterGain;
                if (!observation.authority.isCurrent() || percent === undefined) {
                    throw new Error('Copy observation is stale');
                }
                return new Blob([`gain:${String(percent / 100)}`], { type: 'text/plain' });
            });
            // A platform rejection can occur before it consumes the promised data.
            void payload.catch(fail);
            const item = new ClipboardItem({ 'text/plain': payload });
            void navigator.clipboard.write([item]).catch(fail);
        } catch {
            fail();
        }
    };
    const pasteMasterGain = (): void => {
        const entry = commitQueue.captureEntry();
        if (!entry) {
            return;
        }
        void (async () => {
            let text: string;
            try {
                if (!navigator.clipboard?.readText) {
                    throw new Error('Clipboard unavailable');
                }
                text = await navigator.clipboard.readText();
            } catch {
                if (entry.authority.isCurrent()) {
                    notifyUser('Could not read master gain from the clipboard.', 'error');
                }
                return;
            }
            if (!entry.authority.isCurrent()) {
                return;
            }
            const encoded = text.startsWith('gain:') ? text.slice(5) : '';
            const gain = Number(encoded);
            if (!encoded || String(gain) !== encoded || !Number.isFinite(gain) || gain < 0 || gain > FADER_MAX_GAIN) {
                notifyUser('Clipboard does not contain a valid master gain value.', 'error');
                return;
            }
            commitPastedGain(gain, entry);
        })();
    };
    return { copyMasterGain, pasteMasterGain };
}

const MasterMuteButton = ({ track }: { track: Track }): ReactElement => {
    const actions = useChannelStripActions(track);
    // Unmuting from elsewhere, by undo or a peer, removes the key as well.
    const keyRef = useStripFocusOnRemoval<HTMLSpanElement>();
    return (
        <span ref={keyRef} className="contents">
            <MuteToggle track={track} actions={actions} leavesOnUnmute />
        </span>
    );
};

/** Master takes no recording. Beside narrow strips it keeps their empty row, so its fader matches theirs. */
const MasterArmRow = ({ narrow = false }: { narrow?: boolean }): ReactElement | null => (narrow ? <ArmRow /> : null);

const MasterChannelSurface = ({
    track,
    isSelected = false,
    isTabStop = false,
    narrow,
    displayGain,
    onChange,
    onEnterValue,
    onResetToDefault,
    onCopyValue,
    onPasteValue,
    onInvalidatePendingValue,
}: MasterChannelSurfaceProps): ReactElement => {
    const stripMenu = useStripMenu();

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>, masterTrackId: string): void => {
        if (stripMenu.openFromKey(event)) {
            return;
        }
        handleRovingRowKeyDown(event, 'horizontal', () => selectTrack(masterTrackId));
    };

    const handleContextMenu = (event: MouseEvent<HTMLDivElement>): void => {
        // The menu gives the focus back to whatever held it, which must not be the key that Mute removes.
        event.currentTarget.focus();
        stripMenu.openAtPointer(event);
    };
    const level = withMinusSign(formatGainDb(displayGain));

    return (
        <div
            className="mixer-strip mixer-strip-ground mixer-strip-master flex w-24 shrink-0 cursor-pointer flex-col items-center gap-2 px-1.5 pt-2.5 pb-[7px]"
            role="row"
            tabIndex={isTabStop ? 0 : -1}
            aria-selected={isSelected}
            aria-label="Master channel"
            data-testid="channel-master"
            data-selected={isSelected || undefined}
            onClick={track ? () => selectTrack(track.id) : undefined}
            onKeyDown={track ? (event) => handleKeyDown(event, track.id) : undefined}
            onContextMenu={track ? handleContextMenu : undefined}
        >
            <div className="flex h-7 shrink-0 items-center justify-center gap-1 text-[11px] text-text-secondary">
                <span>Stereo out</span>
                <DawInfoTip about="Master output gain">
                    The Mixer Master fader sets the stereo output level for playback and mixdown. To adjust the level
                    of the Master track before it reaches this fader, select the Master track and change Volume in the
                    Inspector.
                </DawInfoTip>
            </div>
            <MixerLevelReadout
                trackId={null}
                channelName="Master"
                control={
                    <MasterGainControl
                        value={displayGain}
                        onChange={onChange}
                        onEnterValue={onEnterValue}
                        onResetToDefault={onResetToDefault}
                        onCopyValue={onCopyValue}
                        onPasteValue={onPasteValue}
                        onInvalidatePendingValue={onInvalidatePendingValue}
                    />
                }
                value={level}
                narrow={narrow}
                keyRow={<MasterArmRow narrow={narrow} />}
            />
            {/* As high as M, S and the name of another strip, so the fader does not move when the key shows. */}
            <div className="flex h-[55px] w-full shrink-0 flex-col items-center gap-2">
                {track?.muted ? <MasterMuteButton track={track} /> : null}
                <span className="mixer-strip-name grid w-full flex-1 place-items-center pt-[3px] text-[10px] leading-3">
                    Master
                </span>
            </div>
            {track && stripMenu.position ? (
                <MasterStripMenu
                    track={track}
                    position={stripMenu.position}
                    menuRef={stripMenu.menuRef}
                    onClose={stripMenu.close}
                />
            ) : null}
        </div>
    );
};

export const MasterChannelStrip = (props: MasterChannelStripProps): ReactElement => {
    const { track, isSelected, isTabStop, narrow } = props;
    const masterGain = useStore(transportStore, defaultTransportState).masterGain;
    const state = useMasterGainInteractionState();
    const commits = createMasterGainCommitHandlers(state);
    const handlers = createMasterGainControlHandlers(state, commits);
    const clipboard = createMasterGainClipboardActions(state.commitQueue, commits.commitPastedGain);
    const displayGain = state.gestureGain[0] ?? masterGain / 100;

    return (
        <MasterChannelSurface
            track={track}
            isSelected={isSelected}
            isTabStop={isTabStop}
            narrow={narrow}
            displayGain={displayGain}
            onChange={handlers.handleFaderChange}
            onEnterValue={handlers.enterGain}
            onResetToDefault={handlers.resetMasterGainFromMenu}
            onCopyValue={clipboard.copyMasterGain}
            onPasteValue={clipboard.pasteMasterGain}
            onInvalidatePendingValue={handlers.invalidatePendingMasterGain}
        />
    );
};
