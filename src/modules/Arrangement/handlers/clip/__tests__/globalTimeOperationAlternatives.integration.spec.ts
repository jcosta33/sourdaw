import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { automationStore } from '#/modules/Automation/stores';
import {
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import {
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import {
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';
import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip, type Track } from '../../../models/Track';
import { setEnvelope } from '../../../stores/gainEnvelopeStore';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import {
    prepareTimeOperationStateRestore,
    timeOperationRestorePlan,
} from '../../../useCases/timeOperations/prepareTimeOperationStateRestore';
import { reverseRestorePlan } from '../../../useCases/timeOperations/reverseRestorePlan';
import { setTimeOperationDependencies } from '../../../useCases/timeOperations/timeOperationDependencies';
import { isDeleteTimeSessionEntry } from '../validateClipEditSessionEntries';

beforeEach(() => {
    fillActionDispatchRegisteredPorts();
});

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

let stopProjectionBridge: () => void;

function midiClip(id: string, name: string, startBeat: number, endBeat: number, overrides?: Partial<Clip>): Clip {
    return ClipDummy.create({
        id,
        trackId: 'track-1',
        name,
        type: 'midi',
        startBeat,
        endBeat,
        ...overrides,
    });
}

function inactiveLane(points: readonly number[]) {
    return {
        id: 'inactive-lane',
        trackId: 'track-1',
        clipId: 'inactive-in',
        parameterId: 'gain',
        parameterName: 'Gain',
        points: points.map((beat) => ({ beat, value: 0.5, curve: 'linear' as const, tension: 0 })),
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
}

function arrangeAlternatives(): void {
    const stale = midiClip('stale-active', 'Stale Active Snapshot', 0, 3);
    trackStore.set({
        tracks: [
            TrackDummy.create({
                id: 'track-1',
                name: 'Alternatives Track',
                kind: 'midi',
                activeAlternativeId: 'alt-active',
                clips: [midiClip('active-in', 'Active In', 5, 7), midiClip('active-after', 'Active After', 10, 12)],
                alternatives: [
                    { id: 'alt-active', name: 'Active', clips: [stale] },
                    {
                        id: 'alt-inactive',
                        name: 'Inactive',
                        clips: [
                            midiClip('inactive-in', 'Inactive In', 5, 7),
                            midiClip('inactive-after', 'Inactive After', 10, 12),
                        ],
                    },
                ],
            }),
        ],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
    automationStore.set({ lanes: [inactiveLane([5, 7])] });
    flushAutomergeStorageWrites();
}

function arrangeIdenticalAudioAlternatives(includeInactive: boolean): void {
    const clip = (id: string) =>
        ClipDummy.create({
            id,
            trackId: 'track-1',
            name: 'Same Audio Clip',
            type: 'audio',
            startBeat: 5,
            endBeat: 16,
            audioBufferId: 'buffer-1',
        });
    trackStore.set({
        tracks: [
            TrackDummy.create({
                id: 'track-1',
                name: 'Alternatives Track',
                kind: 'audio',
                activeAlternativeId: 'alt-active',
                clips: [clip('clip-active')],
                alternatives: [
                    { id: 'alt-active', name: 'Active', clips: [] },
                    {
                        id: 'alt-inactive',
                        name: 'Inactive',
                        clips: includeInactive ? [clip('clip-inactive')] : [],
                    },
                ],
            }),
        ],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
    setEnvelope('clip-active', {
        clipId: 'clip-active',
        enabled: true,
        points: [{ id: 'env-point', beatOffset: 1, gainDb: -6 }],
    });
    if (includeInactive) {
        setEnvelope('clip-inactive', {
            clipId: 'clip-inactive',
            enabled: true,
            points: [{ id: 'env-inactive-point', beatOffset: 1, gainDb: -6 }],
        });
    }
    flushAutomergeStorageWrites();
}

function requireTrack(): Track {
    const track = trackStore.value?.tracks[0];
    if (!track) {
        throw new Error('Expected the alternatives track');
    }
    return track;
}

function inactiveClips(track: Track): Clip[] {
    const alternative = track.alternatives.find((candidate) => candidate.id === 'alt-inactive');
    if (!alternative) {
        throw new Error('Expected the inactive alternative');
    }
    return alternative.clips;
}

function activeAlternativeClips(track: Track): Clip[] {
    const alternative = track.alternatives.find((candidate) => candidate.id === track.activeAlternativeId);
    if (!alternative) {
        throw new Error('Expected the active alternative');
    }
    return alternative.clips;
}

function shapes(clips: readonly Clip[]) {
    return clips.map((clip) => ({ id: clip.id, startBeat: clip.startBeat, endBeat: clip.endBeat }));
}

function laneBeats(): number[] {
    return (automationStore.value?.lanes ?? []).flatMap((lane) => lane.points.map((point) => point.beat));
}

const lockedAlternativeTimeActions: readonly { name: string; action: AppAction }[] = [
    { name: 'Delete Time', action: { type: 'deleteTime', payload: { startBeat: 4, endBeat: 8 } } },
    { name: 'Insert Time', action: { type: 'insertTime', payload: { atBeat: 4, durationBeats: 2 } } },
    { name: 'Duplicate Time Range', action: { type: 'duplicateTimeRange', payload: { startBeat: 4, endBeat: 8 } } },
];

async function expectUndoRedoRoundTrip(
    action: AppAction,
    assertApplied: (track: Track, lanes: readonly { points: { beat: number }[] }[]) => void
): Promise<void> {
    const originalTrack = structuredClone(requireTrack());
    const originalLanes = structuredClone(automationStore.value?.lanes ?? []);
    const originalStale = structuredClone(activeAlternativeClips(originalTrack));

    await executeAppAction(action);

    const appliedTrack = structuredClone(requireTrack());
    const appliedLanes = structuredClone(automationStore.value?.lanes ?? []);
    expect(appliedTrack.activeAlternativeId).toBe('alt-active');
    expect(activeAlternativeClips(appliedTrack)).toEqual(originalStale);
    assertApplied(appliedTrack, appliedLanes);

    await undo();
    expect(requireTrack()).toEqual(originalTrack);
    expect(requireTrack().activeAlternativeId).toBe('alt-active');
    expect(activeAlternativeClips(requireTrack())).toEqual(originalStale);
    expect(automationStore.value?.lanes ?? []).toEqual(originalLanes);

    await redo();
    expect(requireTrack()).toEqual(appliedTrack);
    expect(requireTrack().activeAlternativeId).toBe('alt-active');
    expect(automationStore.value?.lanes ?? []).toEqual(appliedLanes);
}

describe('global time edits across track alternatives through Command and CRDT', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('global time alternatives integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        sessionStorage.removeItem('sourdaw-undo-session');
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        setTimeOperationDependencies({
            savedRestorePlanValidators: {
                automation: isValidAutomationTimeStateRestorePlan,
                midi: isValidMidiTimeStateRestorePlan,
                timelineMap: isValidTimelineMapStateRestorePlan,
            },
            prepareAutomationTimeOperation,
            prepareAutomationTimeStateRestore,
            prepareMidiGlobalTimeTransaction,
            prepareMidiTimeStateRestore,
            prepareTimelineMapTimeOperation,
            prepareTimelineMapStateRestore,
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        stopProjectionBridge();
        configureAutomergeStoragePort(null);
        sessionStorage.removeItem('sourdaw-undo-session');
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    it('Delete Time transforms inactive alternatives, retires their lane, and undo restores both', async () => {
        arrangeAlternatives();

        await expectUndoRedoRoundTrip({ type: 'deleteTime', payload: { startBeat: 4, endBeat: 8 } }, (track, lanes) => {
            expect(shapes(track.clips)).toEqual([{ id: 'active-after', startBeat: 6, endBeat: 8 }]);
            expect(shapes(inactiveClips(track))).toEqual([{ id: 'inactive-after', startBeat: 6, endBeat: 8 }]);
            expect(lanes).toEqual([]);
        });
    });

    it('Insert Time shifts and grows inactive alternatives with their lane, and undo restores both', async () => {
        arrangeAlternatives();

        await expectUndoRedoRoundTrip(
            { type: 'insertTime', payload: { atBeat: 6, durationBeats: 2 } },
            (track, _lanes) => {
                expect(shapes(track.clips)).toEqual([
                    { id: 'active-in', startBeat: 5, endBeat: 9 },
                    { id: 'active-after', startBeat: 12, endBeat: 14 },
                ]);
                expect(shapes(inactiveClips(track))).toEqual([
                    { id: 'inactive-in', startBeat: 5, endBeat: 9 },
                    { id: 'inactive-after', startBeat: 12, endBeat: 14 },
                ]);
                expect(laneBeats()).toEqual([5, 9]);
                expect(automationStore.value?.lanes[0]?.clipId).toBe('inactive-in');
            }
        );
    });

    it('Duplicate Time Range shifts and copies inactive alternatives, and undo restores both', async () => {
        arrangeAlternatives();

        await expectUndoRedoRoundTrip(
            { type: 'duplicateTimeRange', payload: { startBeat: 4, endBeat: 8 } },
            (track, _lanes) => {
                expect(track.clips).toHaveLength(3);
                expect(shapes(track.clips.slice(0, 2))).toEqual([
                    { id: 'active-in', startBeat: 5, endBeat: 7 },
                    { id: 'active-after', startBeat: 14, endBeat: 16 },
                ]);
                const activeCopy = track.clips[2]!;
                expect(activeCopy.id).not.toBe('active-in');
                expect(shapes([activeCopy])).toEqual([{ id: activeCopy.id, startBeat: 9, endBeat: 11 }]);

                const inactive = inactiveClips(track);
                expect(inactive).toHaveLength(3);
                expect(shapes(inactive.slice(0, 2))).toEqual([
                    { id: 'inactive-in', startBeat: 5, endBeat: 7 },
                    { id: 'inactive-after', startBeat: 14, endBeat: 16 },
                ]);
                const inactiveCopy = inactive[2]!;
                expect(inactiveCopy.id).not.toBe('inactive-in');
                expect(shapes([inactiveCopy])).toEqual([{ id: inactiveCopy.id, startBeat: 9, endBeat: 11 }]);
                expect(laneBeats()).toEqual([5, 7]);
                expect(automationStore.value?.lanes[0]?.clipId).toBe('inactive-in');
            }
        );
    });

    it.each(lockedAlternativeTimeActions)(
        'refuses a locked clip in an inactive alternative for $name on lone dispatch and batch without moving anything',
        async ({ action }) => {
            trackStore.set({
                tracks: [
                    TrackDummy.create({
                        id: 'track-1',
                        name: 'Alternatives Track',
                        kind: 'midi',
                        activeAlternativeId: 'alt-active',
                        clips: [midiClip('active-movable', 'Active Movable', 8, 12)],
                        alternatives: [
                            { id: 'alt-active', name: 'Active', clips: [] },
                            {
                                id: 'alt-inactive',
                                name: 'Inactive',
                                clips: [
                                    midiClip('inactive-locked', 'Alternative Locked Clip', 8, 12, { locked: true }),
                                ],
                            },
                        ],
                    }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            flushAutomergeStorageWrites();
            const before = structuredClone(trackStore.value);
            const historyBefore = undoHistoryStore.value?.past.length ?? 0;
            const refusal =
                'Clip "Alternative Locked Clip" on track "Alternatives Track" is locked and this edit would move it';

            await expect(executeAppAction(action, { source: 'prompt' })).rejects.toMatchObject({
                name: 'AppActionConflictError',
                reason: expect.stringContaining(refusal),
            });
            expect(structuredClone(trackStore.value)).toEqual(before);
            expect(undoHistoryStore.value?.past.length ?? 0).toBe(historyBefore);

            const batchResult = await executeAppActionBatch([action], { source: 'prompt' });
            expect(batchResult).toMatchObject({
                status: 'conflicted',
                reason: expect.stringContaining(refusal),
            });
            expect(structuredClone(trackStore.value)).toEqual(before);
            expect(undoHistoryStore.value?.past.length ?? 0).toBe(historyBefore);
        }
    );

    it.each([
        { name: 'a single active clip', includeInactive: false },
        { name: 'an identical inactive-alternative twin', includeInactive: true },
    ])('keeps the delete time session plan valid with $name', async ({ includeInactive }) => {
        arrangeIdenticalAudioAlternatives(includeInactive);
        await executeAppAction({ type: 'deleteTime', payload: { startBeat: 4, endBeat: 8 } });
        const entry = undoHistoryStore.value?.past[0] as HandlerSessionActionEntry | undefined;
        if (!entry) {
            throw new Error('Expected the delete time session entry');
        }
        if (
            entry.inverseAction?.type !== 'restoreTimeOperationState' ||
            entry.redoAction?.type !== 'restoreTimeOperationState'
        ) {
            throw new Error('Expected restore-time-operation actions');
        }
        const inversePlan = entry.inverseAction.payload.plan;
        const redoPlan = entry.redoAction.payload.plan;

        expect(isDeleteTimeSessionEntry(entry)).toBe(true);
        expect(timeOperationRestorePlan.isValid(inversePlan, { startBeat: 4, endBeat: 8 })).toBe(true);
        expect(timeOperationRestorePlan.isValid(redoPlan, { startBeat: 4, endBeat: 8 })).toBe(true);
        expect(timeOperationRestorePlan.isValid(reverseRestorePlan(inversePlan), { startBeat: 4, endBeat: 8 })).toBe(
            true
        );
        const undoPreparation = prepareTimeOperationStateRestore(inversePlan);
        expect(undoPreparation.status).toBe('ready');
        expect(undoPreparation.apply()).toBe(true);
        expect(prepareTimeOperationStateRestore(redoPlan).status).toBe('ready');
    });
});
