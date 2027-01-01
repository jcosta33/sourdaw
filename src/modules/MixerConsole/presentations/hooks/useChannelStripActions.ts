import { useRef, useState } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    describeTrackRemoval,
    soloTrackExclusive,
    toggleInputMonitoring,
    selectTrack,
    setTrackGain,
    setTrackPan,
} from '#/modules/Arrangement/useCases';
import { releaseTouchAutomation } from '#/modules/Automation/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    executeUserAppAction,
    executeUserAppActionBatch,
    trackPendingForwardCommit,
} from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { type Track } from '../../models/TrackViewTypes';

/**
 * Dispatch options for the strip's performative toggles: the write still runs
 * inside its Automerge transaction; only the claim on the shared, capped action
 * history is declined.
 */
const PERFORMATIVE_TOGGLE = { skipUndo: true } as const;
const NOT_A_GESTURE = { automationRecordingPolicy: 'suppressed' } as const;

type StripCommitQueueOptions = {
    startSynchronouslyWhenIdle?: boolean;
};

function enqueueStripCommit(
    inFlightRef: { current: boolean },
    pendingRef: { current: Promise<void> },
    task: () => Promise<void>,
    { startSynchronouslyWhenIdle = true }: StripCommitQueueOptions = {}
): void {
    const run = (): Promise<void> => task().catch(() => undefined);

    let tail: Promise<void>;
    if (inFlightRef.current || !startSynchronouslyWhenIdle) {
        tail = pendingRef.current.then(run);
    } else {
        tail = run();
    }
    inFlightRef.current = true;

    const settled = trackPendingForwardCommit(
        tail.then(() => {
            if (pendingRef.current === settled) {
                inFlightRef.current = false;
            }
        })
    );
    pendingRef.current = settled;
}

export type ChannelStripActions = {
    select: () => void;
    toggleMute: () => void;
    toggleSolo: (additive: boolean) => void;
    toggleArm: () => void;
    toggleMonitoring: () => void;
    toggleSoloSafeFlag: () => void;
    setGain: (value: number, isTransient?: boolean) => void;
    setGainFromMenu: (request: {
        trackId: string;
        expectedGain: number;
        gain: number;
        shouldExecute: () => boolean;
        onCommitted: () => void;
    }) => void;
    setPanFromMenu: (request: {
        trackId: string;
        expectedPan: number;
        pan: number;
        shouldExecute: () => boolean;
        onCommitted: () => void;
    }) => void;
    setPan: (value: number, isTransient?: boolean) => void;
    setColor: (color: string) => void;
    rename: (name: string) => void;
    removeWithConfirm: () => void;
    toggleVca: (groupId: string) => void;
    createVcaAndAssign: () => void;
    removeFromVca: () => void;
    releaseGainAutomation: () => void;
    releasePanAutomation: () => void;
    /**
     * What the fader and the pan knob should draw. Mid-gesture this is the value
     * under the user's thumb, which project truth deliberately does not yet
     * carry; otherwise it is project truth.
     */
    displayGain: number;
    displayPan: number;
    /** A gain or pan value is being set and has not landed yet. */
    isSettingGain: boolean;
    isSettingPan: boolean;
};

/**
 * Presentation facade for channel-strip controls. Binds a single `Track` to the set of
 * domain actions a channel strip can dispatch. Centralising the bindings here keeps the
 * strip component thin (one import instead of ~14) and computes toggle targets from the
 * bound track so the view does not branch on current state.
 *
 * **Undoable strip edits write through `executeAppAction`, not the bare
 * Arrangement use cases.** Those bare use cases write `trackStore` outside an
 * Automerge transaction and capture nothing, so deleting a track through one
 * would be unrecoverable; the remove-track handler already snapshots clips,
 * devices, routing, automation, MIDI and takes for its `restoreTrack` inverse,
 * and mute, solo, solo-safe, rename and colour all have `undoable: true`
 * handlers. Selection, exclusive solo, input monitoring and transient gain/pan
 * gestures still call their bare use cases. This is only a routing choice at
 * the call sites.
 *
 * **Mute, solo and solo-safe from the buttons are not recorded, deliberately.**
 * Shipping DAWs disagree on whether these belong in undo history, so the
 * deciding fact has to be a local one — and it is `actionHistoryStore`. That
 * store is not a local scratchpad. It is a slot of the *synced* root document,
 * shared with every peer, capped at `MAX_HISTORY` 200 and evicting oldest
 * first, with each eviction revoking the replay capability for the entry that
 * vanished. So a toggle recorded here does not cost this user a slot in their
 * own undo stack; it costs *every collaborator* a slot in a shared, capped one.
 * A mixing pass measured at 7 entries, 6 of them toggles, fills a 50-entry
 * history panel in about seven passes and pushes real structural edits over the
 * eviction edge.
 *
 * The lever is `skipUndo` at this call site rather than `undoable: false` on the
 * three handlers, and the difference is the point. A hand on the M button during
 * a mix is a *performance*; the assistant muting twelve tracks, or the command
 * list issuing the same action, is an *edit*, and an edit must stay reversible.
 * Turning the handlers off would take both. `skipUndo` declines only the history
 * claim: the write still runs inside the Automerge transaction, so it syncs,
 * persists and merges exactly as any other write, and every non-performative
 * dispatcher keeps its entry. That is the same "one canonical write path"
 * this hook exists to enforce — history membership is a separate axis from it.
 *
 * **Gain and pan settle before they commit.** `Fader` and `RotaryKnob` both emit
 * `isTransient` true for each sample under the pointer and false once for the
 * settled value. The transient half drives the audio engine and the automation
 * recorder, through `setTrackGain`/`setTrackPan`'s transient path, so the level
 * follows the fader in real time and a ride performed against a rolling
 * transport still reaches its lane sample by sample; the settled value
 * dispatches, which is what puts one Automerge transaction and one undo entry on
 * a whole sweep. `handleSetTrackGain.describe()` runs before the write, so the
 * inverse it snapshots is the value from before the gesture began rather than
 * the second-to-last pointer sample — one press of undo returns the whole move.
 *
 * What is split is *persistence*, not the gesture: undo granularity and
 * automation resolution are separate questions, and answering the first must not
 * silently answer the second.
 */
export function useChannelStripActions(track: Track): ChannelStripActions {
    // Mid-gesture value, held only for the duration of a drag. Project truth is
    // not written until the gesture settles, so without this the fader would
    // freeze under the user's thumb while the audio moved.
    const [gestureGain, setGestureGain] = useState<number | null>(null);
    const [gesturePan, setGesturePan] = useState<number | null>(null);

    const gainGestureToken = useRef(0);
    const gainGestureOpen = useRef(false);
    const displayedGain = useRef<number | null>(null);
    const pendingGainCommit = useRef<Promise<void>>(Promise.resolve());
    const gainCommitInFlightRef = useRef(false);
    // Recency stamp arming the double-click reset's coalescing. Only a
    // gesture settle's own recording arms it, and only when its commit
    // actually recorded an undo entry: a jittered first click re-committing
    // the unchanged gain is swallowed as a no-op, so the reset that follows
    // must be its own undo step rather than join whatever entry is on top of
    // the stack. A discrete commit never re-arms it.
    const lastGainSettleTime = useRef(0);

    const panGestureToken = useRef(0);
    const panGestureOpen = useRef(false);
    const displayedPan = useRef<number | null>(null);
    const pendingPanCommit = useRef<Promise<void>>(Promise.resolve());
    const panCommitInFlightRef = useRef(false);
    const lastPanSettleTime = useRef(0);

    let displayGain = track.gain;
    if (gestureGain !== null) {
        displayGain = gestureGain;
    }
    let displayPan = track.pan;
    if (gesturePan !== null) {
        displayPan = gesturePan;
    }

    /**
     * Touch mode disarms only after the write it belongs to has landed.
     *
     * `releaseTouchAutomation` clears the lane's armed flag, and the strip also
     * calls it straight from the fader's `pointerup`. That alone is now too
     * early: the commit is a dispatch, so its own `recordAutomationValue` runs
     * *after* the synchronous release and re-arms the lane — which is precisely
     * what `releaseTouchAutomation` exists to prevent, and leaves
     * `applyAutomation` skipping the lane until transport stop. Releasing again
     * in the dispatch continuation puts the release back on the far side of the
     * write. The two calls are not redundant: the pointerup one is what
     * disarms a gesture that ends without a committed change and therefore
     * never dispatches at all.
     */
    const releaseTouch = (parameterId: 'gain' | 'pan'): void => {
        if (track.automationMode === 'touch') {
            releaseTouchAutomation(track.id, parameterId);
        }
    };

    /**
     * Put the engine back on project truth after a commit that never landed.
     *
     * The transient half of a gesture drives the engine and nothing else, so a
     * rejected commit that only restored the *display* left the strip reading
     * project truth, the project agreeing, every peer hearing project truth —
     * and this user alone hearing the abandoned value, silently, until the next
     * write to that track. `trackStore` is read here rather than the bound
     * `track` prop because a commit can fail *after* it wrote (an
     * `AppActionCommittedError` from a post-commit effect), in which case truth
     * is the new value and the prop in this closure is a render behind.
     *
     * Routed through `setTrackGain`/`setTrackPan` with
     * `automationRecordingPolicy: 'suppressed'`, keeping the Toaster pad pan
     * mirror aligned on pan while ensuring restoring project truth after a
     * failed commit never records into an active automation pass.
     */
    const restoreEngineFromProjectTruth = (parameterId: 'gain' | 'pan'): void => {
        const committed = trackStore.value?.tracks.find((candidate) => candidate.id === track.id);
        if (parameterId === 'gain') {
            setTrackGain(track.id, committed?.gain ?? track.gain, true, NOT_A_GESTURE);
            return;
        }
        setTrackPan(track.id, committed?.pan ?? track.pan, true, NOT_A_GESTURE);
    };

    /**
     * Runs once a settle's dispatch has landed, whichever token it was
     * issued under. If no newer gesture has opened and no newer settle has
     * landed since, this settle is still the display and engine's owner and
     * reconciles both from project truth as before. Otherwise something
     * newer has already taken over — restoring here would clobber it with
     * this stale commit's outcome, so this instead re-asserts whatever
     * `displayedGain`/`displayedPan` currently holds on the engine with
     * automation recording suppressed (the newer gesture or its own commit
     * owns recording that value), and leaves the display state untouched; its
     * own eventual settle reconciles the rest.
     */
    const settleContinuation = (parameterId: 'gain' | 'pan', token: number): void => {
        if (parameterId === 'gain') {
            if (gainGestureToken.current === token) {
                setGestureGain(null);
                displayedGain.current = null;
                return;
            }
            if (displayedGain.current !== null) {
                setTrackGain(track.id, displayedGain.current, true, NOT_A_GESTURE);
            }
            return;
        }

        if (panGestureToken.current === token) {
            setGesturePan(null);
            displayedPan.current = null;
            return;
        }
        if (displayedPan.current !== null) {
            setTrackPan(track.id, displayedPan.current, true, NOT_A_GESTURE);
        }
    };

    /**
     * The coalescing decision runs at commit time, not at event time: the
     * pending-commit chain serializes it behind the settle it would merge
     * with, so that settle's stamp — if it recorded anything — is already
     * visible here. The stamp itself is written only when the dispatch left
     * the entry it recorded on top of the undo stack; a no-op or conflicted
     * settle records nothing and must not arm the reset that follows.
     */
    const commitGain = async (value: number, token: number, wasGestureSettle: boolean): Promise<void> => {
        let coalesceWithPrevious = false;
        if (!wasGestureSettle && performance.now() - lastGainSettleTime.current <= 500) {
            coalesceWithPrevious = true;
            lastGainSettleTime.current = 0;
        }
        try {
            const currentTrack = trackStore.value?.tracks.find((candidate) => candidate.id === track.id);
            const expectedGain = currentTrack?.gain ?? track.gain;
            const action: AppAction = {
                type: 'setTrackGain',
                payload: { trackId: track.id, gain: value, expectedGain },
            };
            const options = coalesceWithPrevious ? { coalesceWithPrevious: true } : undefined;
            if (options) {
                await executeAppAction(action, options);
            } else {
                await executeAppAction(action);
            }
            // Only a gesture settle's own recording arms the window; a
            // discrete commit never re-arms. A keyboard nudge records too,
            // but letting it re-arm would chain the next burst of nudges into
            // one undo group and take away stepping back a single nudge. And
            // the stack top must be the entry THIS dispatch recorded — the
            // undo entry stores the dispatched action object by reference —
            // so a foreign recording landing inside the held-open await (the
            // persistence barrier can hold it for real time) must not arm the
            // reset, even when it targets the same track.
            const stackTop = undoHistoryStore.value?.past.at(-1);
            if (wasGestureSettle && stackTop?.kind === 'action' && stackTop.action === action) {
                lastGainSettleTime.current = performance.now();
            }
        } catch (error) {
            logger.error(new Error('Channel strip commit failed for action: setTrackGain', { cause: error }));
            if (gainGestureToken.current === token) {
                restoreEngineFromProjectTruth('gain');
            }
        } finally {
            settleContinuation('gain', token);
            if (gainGestureToken.current === token) {
                releaseTouch('gain');
            }
        }
    };

    const commitPan = async (value: number, token: number, wasGestureSettle: boolean): Promise<void> => {
        let coalesceWithPrevious = false;
        if (!wasGestureSettle && performance.now() - lastPanSettleTime.current <= 500) {
            coalesceWithPrevious = true;
            lastPanSettleTime.current = 0;
        }
        try {
            const currentTrack = trackStore.value?.tracks.find((candidate) => candidate.id === track.id);
            const expectedPan = currentTrack?.pan ?? track.pan;
            const action: AppAction = {
                type: 'setTrackPan',
                payload: { trackId: track.id, pan: value, expectedPan },
            };
            const options = coalesceWithPrevious ? { coalesceWithPrevious: true } : undefined;
            if (options) {
                await executeAppAction(action, options);
            } else {
                await executeAppAction(action);
            }
            // Same rule as `commitGain`: only a gesture settle's own recording
            // arms the window and a discrete commit never re-arms, and the
            // stack top must be the entry this dispatch recorded, never a
            // foreign recording that slipped in while the await was held open.
            const stackTop = undoHistoryStore.value?.past.at(-1);
            if (wasGestureSettle && stackTop?.kind === 'action' && stackTop.action === action) {
                lastPanSettleTime.current = performance.now();
            }
        } catch (error) {
            logger.error(new Error('Channel strip commit failed for action: setTrackPan', { cause: error }));
            if (panGestureToken.current === token) {
                restoreEngineFromProjectTruth('pan');
            }
        } finally {
            settleContinuation('pan', token);
            if (panGestureToken.current === token) {
                releaseTouch('pan');
            }
        }
    };

    return {
        select: () => selectTrack(track.id),
        toggleMute: () => {
            void executeUserAppAction(
                {
                    type: 'muteTrack',
                    payload: { trackId: track.id, muted: !track.muted, expectedMuted: track.muted },
                },
                PERFORMATIVE_TOGGLE
            );
        },
        toggleSolo: (additive) => {
            if (additive) {
                void executeUserAppAction(
                    { type: 'soloTrack', payload: { trackId: track.id, soloed: !track.soloed } },
                    PERFORMATIVE_TOGGLE
                );
                return;
            }
            // Exclusive solo has no `AppAction`: it rewrites every track's solo
            // flag at once, and the only handler that can do that
            // (`restoreTrackSoloStates`) is an inverse-only, `undoable: false`
            // action. Giving it an action means a new handler that can compute
            // its own inverse, which is more than this routing change is. A plain
            // solo click stays unrecorded while a ⌘-click does not.
            soloTrackExclusive(track.id);
        },
        toggleArm: () => {
            void executeUserAppAction({
                type: 'armTrack',
                payload: { trackId: track.id, armed: !track.armed },
            });
        },
        toggleMonitoring: () => toggleInputMonitoring(track.id),
        toggleSoloSafeFlag: () => {
            void executeUserAppAction({ type: 'toggleSoloSafe', payload: { trackId: track.id } }, PERFORMATIVE_TOGGLE);
        },
        setGain: (value, isTransient = false) => {
            if (isTransient) {
                if (!gainGestureOpen.current) {
                    gainGestureToken.current += 1;
                }
                gainGestureOpen.current = true;
                displayedGain.current = value;
                setGestureGain(value);
                setTrackGain(track.id, value, true);
                return;
            }
            const wasOpen = gainGestureOpen.current;
            gainGestureOpen.current = false;
            gainGestureToken.current += 1;
            const token = gainGestureToken.current;
            displayedGain.current = value;
            setGestureGain(value);
            if (!wasOpen) {
                setTrackGain(track.id, value, true);
            }
            enqueueStripCommit(gainCommitInFlightRef, pendingGainCommit, () => commitGain(value, token, wasOpen));
        },
        setGainFromMenu: ({ trackId, expectedGain, gain, shouldExecute, onCommitted }) => {
            enqueueStripCommit(
                gainCommitInFlightRef,
                pendingGainCommit,
                async () => {
                    if (!shouldExecute()) {
                        return;
                    }
                    try {
                        await executeUserAppAction(
                            {
                                type: 'setTrackGain',
                                payload: { trackId, gain, expectedGain, automationRecordingPolicy: 'suppressed' },
                            },
                            {
                                shouldExecute,
                                onCommitted: () => {
                                    lastGainSettleTime.current = 0;
                                    onCommitted();
                                },
                            }
                        );
                    } catch (error) {
                        logger.error(new Error('Channel strip menu gain commit failed', { cause: error }));
                    }
                },
                { startSynchronouslyWhenIdle: false }
            );
        },
        setPanFromMenu: ({ trackId, expectedPan, pan, shouldExecute, onCommitted }) => {
            enqueueStripCommit(
                panCommitInFlightRef,
                pendingPanCommit,
                async () => {
                    if (!shouldExecute()) {
                        return;
                    }
                    try {
                        await executeUserAppAction(
                            {
                                type: 'setTrackPan',
                                payload: {
                                    trackId,
                                    pan,
                                    expectedPan,
                                    automationRecordingPolicy: 'suppressed',
                                },
                            },
                            {
                                shouldExecute,
                                onCommitted: () => {
                                    lastPanSettleTime.current = 0;
                                    onCommitted();
                                },
                            }
                        );
                    } catch (error) {
                        logger.error(new Error('Channel strip menu pan commit failed', { cause: error }));
                    }
                },
                { startSynchronouslyWhenIdle: false }
            );
        },
        setPan: (value, isTransient = false) => {
            if (isTransient) {
                if (!panGestureOpen.current) {
                    panGestureToken.current += 1;
                }
                panGestureOpen.current = true;
                displayedPan.current = value;
                setGesturePan(value);
                setTrackPan(track.id, value, true);
                return;
            }
            const wasOpen = panGestureOpen.current;
            panGestureOpen.current = false;
            panGestureToken.current += 1;
            const token = panGestureToken.current;
            displayedPan.current = value;
            setGesturePan(value);
            if (!wasOpen) {
                setTrackPan(track.id, value, true);
            }
            enqueueStripCommit(panCommitInFlightRef, pendingPanCommit, () => commitPan(value, token, wasOpen));
        },
        setColor: (color) => {
            void executeUserAppAction({ type: 'setTrackColor', payload: { trackId: track.id, color } });
        },
        rename: (name) => {
            void executeUserAppAction({ type: 'renameTrack', payload: { trackId: track.id, name } });
        },
        removeWithConfirm: () => {
            void (async () => {
                const ok = await confirmUser(describeTrackRemoval(track));
                if (ok) {
                    void executeUserAppAction({ type: 'removeTrack', payload: { trackId: track.id } });
                }
            })();
        },
        toggleVca: (vcaTrackId) => {
            const projectIdentity = captureProjectIdentity();
            const nextVcaTrackId = track.vcaGroupId === vcaTrackId ? null : vcaTrackId;
            void executeUserAppAction(
                {
                    type: 'setTrackVca',
                    payload: {
                        trackId: track.id,
                        vcaTrackId: nextVcaTrackId,
                        expectedVcaTrackId: track.vcaGroupId ?? null,
                    },
                },
                { shouldExecute: () => captureProjectIdentity() === projectIdentity }
            );
        },
        createVcaAndAssign: () => {
            const projectIdentity = captureProjectIdentity();
            const vcaCount = (trackStore.value?.tracks ?? []).filter((candidate) => candidate.kind === 'vca').length;
            const vcaTrackId = `track-${crypto.randomUUID()}`;
            const vcaName = `VCA ${String(vcaCount + 1)}`;
            void executeUserAppActionBatch(
                [
                    {
                        type: 'addTrack',
                        payload: { id: vcaTrackId, name: vcaName, kind: 'vca', select: false },
                    },
                    {
                        type: 'setTrackVca',
                        payload: {
                            trackId: track.id,
                            vcaTrackId,
                            expectedVcaTrackId: track.vcaGroupId ?? null,
                        },
                    },
                ],
                {
                    groupLabel: `Create ${vcaName} and assign track`,
                    shouldExecute: () => captureProjectIdentity() === projectIdentity,
                }
            );
        },
        removeFromVca: () => {
            const projectIdentity = captureProjectIdentity();
            void executeUserAppAction(
                {
                    type: 'setTrackVca',
                    payload: {
                        trackId: track.id,
                        vcaTrackId: null,
                        expectedVcaTrackId: track.vcaGroupId ?? null,
                    },
                },
                { shouldExecute: () => captureProjectIdentity() === projectIdentity }
            );
        },
        releaseGainAutomation: () => releaseTouch('gain'),
        releasePanAutomation: () => releaseTouch('pan'),
        displayGain,
        displayPan,
        isSettingGain: gestureGain !== null,
        isSettingPan: gesturePan !== null,
    };
}
