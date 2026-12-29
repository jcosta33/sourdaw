import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectAudioLoopPassSegments } from '#/utils/audioSourceTime';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function clipById(trackId: string, clipId: string) {
    return trackStore.value?.tracks.find((track) => track.id === trackId)?.clips.find((clip) => clip.id === clipId);
}

function clipsOn(trackId: string) {
    return trackStore.value?.tracks.find((track) => track.id === trackId)?.clips ?? [];
}

function createClipAutomationLane(id: string, clipId: string, beat: number, value: number) {
    return {
        id,
        trackId: 'track-1',
        clipId,
        parameterId: 'volume',
        parameterName: 'Volume',
        points: [{ beat, value, curve: 'linear' as const, tension: 0 }],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
}

describe('handleMoveClips ripple over a legacy misplaced clip', () => {
    let notifications: NotifyPayload[] = [];
    let unsubscribeFromNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('move clips ripple legacy clip');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: true });
        automationStore.set({ lanes: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        // A project saved before the placement rule: an audio clip parked on a
        // MIDI track, with a MIDI follower the ripple must keep consistent with.
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    name: 'Host',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({
                            id: 'clip-1',
                            type: 'audio',
                            trackId: 'track-1',
                            startBeat: 2,
                            endBeat: 10,
                        }),
                        ClipDummy.create({
                            id: 'clip-2',
                            type: 'midi',
                            trackId: 'track-1',
                            startBeat: 12,
                            endBeat: 16,
                        }),
                    ],
                }),
                TrackDummy.create({ id: 'track-2', name: 'Other', kind: 'midi', clips: [] }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        Container.clear();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automationStore.set({ lanes: [] });
        timelineEditingStore.set(defaultTimelineEditingState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('lands a same-host ripple move with its neighbors shifted consistently', async () => {
        // Retiming on its own host changes no placement, so the move must go
        // through — and the follower's shift must describe a move that actually
        // happened, or the timeline and its inverse diverge.
        const action = {
            type: 'moveClips' as const,
            payload: {
                moves: [{ clipId: 'clip-1', trackId: 'track-1', startBeat: 20 }],
                ripple: true,
            },
        };
        expect(await executeAppActionBatch([action], { source: 'prompt' })).toMatchObject({
            status: 'committed',
        });

        expect(clipById('track-1', 'clip-1')).toMatchObject({ trackId: 'track-1', startBeat: 20, endBeat: 28 });
        expect(clipById('track-1', 'clip-2')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipsOn('track-2')).toEqual([]);

        await undo();

        expect(clipById('track-1', 'clip-1')).toMatchObject({ trackId: 'track-1', startBeat: 2, endBeat: 10 });
        expect(clipById('track-1', 'clip-2')).toMatchObject({ startBeat: 12, endBeat: 16 });
    });

    it('moves a physical loop neighbor through a typed ripple action and restores its source phase on Undo', async () => {
        const mover = ClipDummy.create({ id: 'mover', trackId: 'track-1', startBeat: 2, endBeat: 6 });
        const neighbor = ClipDummy.create({
            id: 'neighbor',
            trackId: 'track-1',
            startBeat: 12,
            endBeat: 20,
            audioOffsetBeats: 99,
            audioOffsetSeconds: -0.25,
            audioUnwrappedOffsetSeconds: 3.5,
            audioLoopStartSeconds: 1.5,
            audioLoopPassEntrySeconds: 4.5,
            audioLoopPassOriginBeat: 10,
            loopOriginBeat: 8,
            loopEnabled: true,
            loopLength: 4,
            stretchMode: 'timestretch',
            stretchRatio: 2,
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [mover, neighbor] })],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const rawNeighbor = () =>
            getCrdtDoc<{ tracks?: NonNullable<(typeof trackStore)['value']> }>('root')?.tracks?.tracks[0]?.clips.find(
                (clip) => clip.id === 'neighbor'
            );
        const projectedNeighbor = () => clipById('track-1', 'neighbor');
        const expectPhase = (startBeat: number, passOriginBeat: number) => {
            for (const clip of [rawNeighbor(), projectedNeighbor()]) {
                expect(clip).toMatchObject({
                    startBeat,
                    endBeat: startBeat + 8,
                    audioOffsetSeconds: -0.25,
                    audioUnwrappedOffsetSeconds: 3.5,
                    audioLoopStartSeconds: 1.5,
                    audioLoopPassEntrySeconds: 4.5,
                    audioLoopPassOriginBeat: passOriginBeat,
                    loopOriginBeat: startBeat - 4,
                });
            }
            const clip = projectedNeighbor()!;
            const secondsAtBeat = (beat: number) => (beat <= 12 ? beat / 2 : 6 + beat - 12);
            const windows = [startBeat, startBeat + 4].flatMap((iterationStartBeat) =>
                projectAudioLoopPassSegments({
                    clip,
                    loopLengthBeats: 4,
                    iterationStartBeat,
                    iterationEndBeat: iterationStartBeat + 4,
                    stretchRatio: 2,
                    tempoAtClipStart: startBeat < 12 ? 120 : 60,
                    secondsAtBeat,
                }).map((part) => [iterationStartBeat + part.startOffsetBeats, part.sourceStartSeconds])
            );
            expect(windows).toEqual([
                [startBeat, -0.25],
                [startBeat + 2, 4.5],
                [startBeat + 4, 1.5],
                [startBeat + 6, 4.5],
            ]);
        };

        expect(
            await executeAppActionBatch(
                [
                    {
                        type: 'moveClips',
                        payload: { moves: [{ clipId: 'mover', trackId: 'track-1', startBeat: 20 }], ripple: true },
                    },
                ],
                { source: 'prompt' }
            )
        ).toMatchObject({ status: 'committed' });
        expectPhase(8, 6);
        await undo();
        expectPhase(12, 10);
        await redo();
        expectPhase(8, 6);
    });

    it('claims a no-op leg origin in the inverse of a multi-clip ripple gesture without phantom neighbor shifts', async () => {
        // Leg 1 moves clip-1 [2, 10) (duration 8) to 14 and ripples clip-2 [12, 16)
        // backward by 8 to [4, 8) — exactly clip-2's own target in this gesture.
        // Leg 2 is a no-op for clip-2: it must still be recorded as landed in
        // movedClips, and must NOT plan/record a phantom shift for clip-1.
        automationStore.set({
            lanes: [
                createClipAutomationLane('lane-1', 'clip-1', 4, 0.5),
                createClipAutomationLane('lane-2', 'clip-2', 14, 0.8),
            ],
        });
        const laneBeat = (laneId: string) =>
            automationStore.value?.lanes.find((lane) => lane.id === laneId)?.points[0]?.beat;

        const action = {
            type: 'moveClips' as const,
            payload: {
                moves: [
                    { clipId: 'clip-1', trackId: 'track-1', startBeat: 14 },
                    { clipId: 'clip-2', trackId: 'track-1', startBeat: 4 },
                ],
                ripple: true,
            },
        };
        expect(await executeAppActionBatch([action], { source: 'prompt' })).toMatchObject({
            status: 'committed',
        });

        expect(clipById('track-1', 'clip-1')).toMatchObject({ trackId: 'track-1', startBeat: 14, endBeat: 22 });
        expect(clipById('track-1', 'clip-2')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(laneBeat('lane-1')).toBe(16);
        expect(laneBeat('lane-2')).toBe(6);
        expect(clipsOn('track-2')).toEqual([]);

        expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
            kind: 'action',
            inverseAction: {
                type: 'restoreClipMoves',
                payload: {
                    movedClips: [
                        { clipId: 'clip-1', trackId: 'track-1', startBeat: 2 },
                        { clipId: 'clip-2', trackId: 'track-1', startBeat: 12 },
                    ],
                    neighborShifts: [],
                },
            },
        });

        await undo();

        expect(clipById('track-1', 'clip-1')).toMatchObject({ trackId: 'track-1', startBeat: 2, endBeat: 10 });
        expect(clipById('track-1', 'clip-2')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(laneBeat('lane-1')).toBe(4);
        expect(laneBeat('lane-2')).toBe(14);

        await redo();

        expect(clipById('track-1', 'clip-1')).toMatchObject({ trackId: 'track-1', startBeat: 14, endBeat: 22 });
        expect(clipById('track-1', 'clip-2')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(laneBeat('lane-1')).toBe(16);
        expect(laneBeat('lane-2')).toBe(6);
    });

    it('plans multi-clip ripple legs from live positions and restores exact pre-gesture state on Undo/Redo', async () => {
        const seedFourContiguousClips = () => {
            trackStore.set({
                tracks: [
                    TrackDummy.create({
                        id: 'track-1',
                        name: 'Synth',
                        kind: 'midi',
                        clips: [
                            ClipDummy.create({ id: 'a', type: 'midi', trackId: 'track-1', startBeat: 0, endBeat: 4 }),
                            ClipDummy.create({ id: 'b', type: 'midi', trackId: 'track-1', startBeat: 4, endBeat: 8 }),
                            ClipDummy.create({ id: 'c', type: 'midi', trackId: 'track-1', startBeat: 8, endBeat: 12 }),
                            ClipDummy.create({ id: 'd', type: 'midi', trackId: 'track-1', startBeat: 12, endBeat: 16 }),
                        ],
                    }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            automationStore.set({
                lanes: [
                    createClipAutomationLane('lane-a', 'a', 1, 0.2),
                    createClipAutomationLane('lane-b', 'b', 5, 0.4),
                    createClipAutomationLane('lane-c', 'c', 9, 0.6),
                    createClipAutomationLane('lane-d', 'd', 13, 0.8),
                ],
            });
        };
        const laneBeat = (laneId: string) =>
            automationStore.value?.lanes.find((lane) => lane.id === laneId)?.points[0]?.beat;

        // Case 1: moves [A -> 4, B -> 8].
        // Leg 1 places B at [0, 4) and A at [4, 8). Leg 2 must plan from B's live start 0
        // (not stale origin 4) so A closes [0, 4), C closes [4, 8), B lands at [8, 12), D stays [12, 16).
        seedFourContiguousClips();
        expect(
            await executeAppActionBatch(
                [
                    {
                        type: 'moveClips',
                        payload: {
                            moves: [
                                { clipId: 'a', trackId: 'track-1', startBeat: 4 },
                                { clipId: 'b', trackId: 'track-1', startBeat: 8 },
                            ],
                            ripple: true,
                        },
                    },
                ],
                { source: 'prompt' }
            )
        ).toMatchObject({ status: 'committed' });

        expect(clipById('track-1', 'a')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('track-1', 'c')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('track-1', 'b')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('track-1', 'd')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(laneBeat('lane-a')).toBe(1);
        expect(laneBeat('lane-c')).toBe(5);
        expect(laneBeat('lane-b')).toBe(9);
        expect(laneBeat('lane-d')).toBe(13);

        await undo();

        expect(clipById('track-1', 'a')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('track-1', 'b')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('track-1', 'c')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('track-1', 'd')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(laneBeat('lane-a')).toBe(1);
        expect(laneBeat('lane-b')).toBe(5);
        expect(laneBeat('lane-c')).toBe(9);
        expect(laneBeat('lane-d')).toBe(13);

        await redo();

        expect(clipById('track-1', 'a')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('track-1', 'c')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('track-1', 'b')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('track-1', 'd')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(laneBeat('lane-a')).toBe(1);
        expect(laneBeat('lane-c')).toBe(5);
        expect(laneBeat('lane-b')).toBe(9);
        expect(laneBeat('lane-d')).toBe(13);

        // Case 2: moves [A -> 8, B -> 12].
        // Undo must restore A [0, 4) (auto 1), B [4, 8) (auto 5), C [8, 12) (auto 9), D [12, 16) (auto 13)
        // without neighborShifts clobbering A back to its post-Leg-1 position [8, 12).
        clearUndoHistory();
        seedFourContiguousClips();
        expect(
            await executeAppActionBatch(
                [
                    {
                        type: 'moveClips',
                        payload: {
                            moves: [
                                { clipId: 'a', trackId: 'track-1', startBeat: 8 },
                                { clipId: 'b', trackId: 'track-1', startBeat: 12 },
                            ],
                            ripple: true,
                        },
                    },
                ],
                { source: 'prompt' }
            )
        ).toMatchObject({ status: 'committed' });

        expect(clipById('track-1', 'c')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('track-1', 'a')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('track-1', 'd')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('track-1', 'b')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(laneBeat('lane-c')).toBe(1);
        expect(laneBeat('lane-a')).toBe(5);
        expect(laneBeat('lane-d')).toBe(9);
        expect(laneBeat('lane-b')).toBe(13);

        await undo();

        expect(clipById('track-1', 'a')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('track-1', 'b')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('track-1', 'c')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('track-1', 'd')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(laneBeat('lane-a')).toBe(1);
        expect(laneBeat('lane-b')).toBe(5);
        expect(laneBeat('lane-c')).toBe(9);
        expect(laneBeat('lane-d')).toBe(13);

        await redo();

        expect(clipById('track-1', 'c')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('track-1', 'a')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('track-1', 'd')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('track-1', 'b')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(laneBeat('lane-c')).toBe(1);
        expect(laneBeat('lane-a')).toBe(5);
        expect(laneBeat('lane-d')).toBe(9);
        expect(laneBeat('lane-b')).toBe(13);
    });

    it('conserves timeline length, closes the source gap, and restores collateral automation on rightward ripple move', async () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    name: 'Synth',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({ id: 'a', type: 'midi', trackId: 'track-1', startBeat: 0, endBeat: 4 }),
                        ClipDummy.create({ id: 'b', type: 'midi', trackId: 'track-1', startBeat: 4, endBeat: 8 }),
                        ClipDummy.create({ id: 'c', type: 'midi', trackId: 'track-1', startBeat: 8, endBeat: 12 }),
                        ClipDummy.create({ id: 'd', type: 'midi', trackId: 'track-1', startBeat: 12, endBeat: 16 }),
                    ],
                }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        automationStore.set({
            lanes: [
                createClipAutomationLane('lane-a', 'a', 1, 0.5),
                createClipAutomationLane('lane-b', 'b', 5, 0.7),
                createClipAutomationLane('lane-c', 'c', 9, 0.8),
            ],
        });

        const laneBeat = (laneId: string) =>
            automationStore.value?.lanes.find((lane) => lane.id === laneId)?.points[0]?.beat;

        expect(
            await executeAppActionBatch(
                [
                    {
                        type: 'moveClips',
                        payload: { moves: [{ clipId: 'a', trackId: 'track-1', startBeat: 4 }], ripple: true },
                    },
                ],
                { source: 'prompt' }
            )
        ).toMatchObject({ status: 'committed' });

        // B closed the gap to [0, 4), A landed at [4, 8), and C/D stayed at [8, 12)/[12, 16).
        // Total arrangement length stays 16 with zero gap and zero overlap.
        expect(clipById('track-1', 'b')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('track-1', 'a')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('track-1', 'c')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('track-1', 'd')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(Math.max(...clipsOn('track-1').map((clip) => clip.endBeat))).toBe(16);
        expect(laneBeat('lane-a')).toBe(5);
        expect(laneBeat('lane-b')).toBe(1);
        expect(laneBeat('lane-c')).toBe(9);

        expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
            kind: 'action',
            inverseAction: {
                type: 'restoreClipMoves',
                payload: {
                    movedClips: [{ clipId: 'a', trackId: 'track-1', startBeat: 0 }],
                    neighborShifts: [{ clipId: 'b', origStartBeat: 4, origEndBeat: 8 }],
                },
            },
        });

        await undo();

        expect(clipById('track-1', 'a')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('track-1', 'b')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('track-1', 'c')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('track-1', 'd')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(laneBeat('lane-a')).toBe(1);
        expect(laneBeat('lane-b')).toBe(5);
        expect(laneBeat('lane-c')).toBe(9);

        await redo();

        expect(clipById('track-1', 'b')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('track-1', 'a')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('track-1', 'c')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('track-1', 'd')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(laneBeat('lane-a')).toBe(5);
        expect(laneBeat('lane-b')).toBe(1);
        expect(laneBeat('lane-c')).toBe(9);
    });

    it('conserves timeline length and closes the vacated slot on a leftward ripple move with Undo/Redo', async () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    name: 'Synth',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({ id: 'a', type: 'midi', trackId: 'track-1', startBeat: 0, endBeat: 4 }),
                        ClipDummy.create({ id: 'b', type: 'midi', trackId: 'track-1', startBeat: 4, endBeat: 8 }),
                        ClipDummy.create({ id: 'c', type: 'midi', trackId: 'track-1', startBeat: 8, endBeat: 12 }),
                        ClipDummy.create({ id: 'd', type: 'midi', trackId: 'track-1', startBeat: 12, endBeat: 16 }),
                    ],
                }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        automationStore.set({
            lanes: [createClipAutomationLane('lane-b', 'b', 6, 0.6), createClipAutomationLane('lane-d', 'd', 14, 0.4)],
        });

        const laneBeat = (laneId: string) =>
            automationStore.value?.lanes.find((lane) => lane.id === laneId)?.points[0]?.beat;

        expect(
            await executeAppActionBatch(
                [
                    {
                        type: 'moveClips',
                        payload: { moves: [{ clipId: 'c', trackId: 'track-1', startBeat: 0 }], ripple: true },
                    },
                ],
                { source: 'prompt' }
            )
        ).toMatchObject({ status: 'committed' });

        // C landed at [0, 4), A/B opened right by +4, and D stayed at [12, 16) (total stays 16).
        expect(clipById('track-1', 'c')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('track-1', 'a')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('track-1', 'b')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('track-1', 'd')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(Math.max(...clipsOn('track-1').map((clip) => clip.endBeat))).toBe(16);
        expect(laneBeat('lane-b')).toBe(10);
        expect(laneBeat('lane-d')).toBe(14);

        await undo();

        expect(clipById('track-1', 'a')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('track-1', 'b')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('track-1', 'c')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('track-1', 'd')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(laneBeat('lane-b')).toBe(6);
        expect(laneBeat('lane-d')).toBe(14);

        await redo();

        expect(clipById('track-1', 'c')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('track-1', 'a')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('track-1', 'b')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('track-1', 'd')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(laneBeat('lane-b')).toBe(10);
        expect(laneBeat('lane-d')).toBe(14);
    });

    it('stops a whole same-host ripple plan when the move is refused, neighbors included', async () => {
        // A locked clip cannot move, so its ripple plan must not run: shifting
        // the follower around a refused move would strand the clip at its
        // source, open a hole where it should have landed, and record an
        // inverse describing shifts over a move that never happened.
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    name: 'Host',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({
                            id: 'clip-1',
                            type: 'audio',
                            trackId: 'track-1',
                            startBeat: 2,
                            endBeat: 10,
                            locked: true,
                        }),
                        ClipDummy.create({
                            id: 'clip-2',
                            type: 'midi',
                            trackId: 'track-1',
                            startBeat: 12,
                            endBeat: 16,
                        }),
                    ],
                }),
                TrackDummy.create({ id: 'track-2', name: 'Other', kind: 'midi', clips: [] }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const action = {
            type: 'moveClips' as const,
            payload: {
                moves: [{ clipId: 'clip-1', trackId: 'track-1', startBeat: 20 }],
                ripple: true,
            },
        };
        // A batch whose handler writes nothing surfaces as conflicted.
        expect(await executeAppActionBatch([action], { source: 'prompt' })).toMatchObject({
            status: 'conflicted',
        });

        expect(clipById('track-1', 'clip-1')).toMatchObject({ startBeat: 2, endBeat: 10 });
        expect(clipById('track-1', 'clip-2')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(notifications).toEqual([]);
    });

    it('refuses a whole cross-host ripple move onto an incompatible host, neighbors included', async () => {
        // The audio clip moving to the second MIDI track is refused by the
        // placement rule: the whole gesture commits nothing and every clip
        // stays where it was.
        const action = {
            type: 'moveClips' as const,
            payload: {
                moves: [{ clipId: 'clip-1', trackId: 'track-2', startBeat: 20 }],
                ripple: true,
            },
        };
        // A batch whose handler writes nothing surfaces as conflicted.
        expect(await executeAppActionBatch([action], { source: 'prompt' })).toMatchObject({
            status: 'conflicted',
        });

        expect(clipById('track-1', 'clip-1')).toMatchObject({ trackId: 'track-1', startBeat: 2, endBeat: 10 });
        expect(clipById('track-1', 'clip-2')).toMatchObject({ startBeat: 12, endBeat: 16 });
        expect(clipsOn('track-2')).toEqual([]);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(notifications).toEqual([]);
    });

    it('keeps clip-scoped automation exact when a mixed gesture ripples a clip in Leg 1 then moves it cross-track in Leg 2, across Undo/Redo', async () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 't1',
                    name: 'Track 1',
                    kind: 'audio',
                    clips: [
                        ClipDummy.create({ id: 'clip-a', trackId: 't1', startBeat: 0, endBeat: 4 }),
                        ClipDummy.create({
                            id: 'clip-b',
                            trackId: 't1',
                            startBeat: 4,
                            endBeat: 8,
                            loopOriginBeat: 4,
                        }),
                        ClipDummy.create({ id: 'clip-c', trackId: 't1', startBeat: 8, endBeat: 12 }),
                    ],
                }),
                TrackDummy.create({ id: 't2', name: 'Track 2', kind: 'audio', clips: [] }),
            ],
            selectedTrackId: 't1',
            ghostClips: [],
        });
        automationStore.set({
            lanes: [{ ...createClipAutomationLane('lane-b', 'clip-b', 5, 0.7), trackId: 't1' }],
        });

        const laneB = () => automationStore.value?.lanes.find((lane) => lane.id === 'lane-b');

        expect(
            await executeAppActionBatch(
                [
                    {
                        type: 'moveClips',
                        payload: {
                            moves: [
                                { clipId: 'clip-a', trackId: 't1', startBeat: 4 },
                                { clipId: 'clip-b', trackId: 't2', startBeat: 10 },
                            ],
                            ripple: true,
                        },
                    },
                ],
                { source: 'prompt' }
            )
        ).toMatchObject({ status: 'committed' });

        expect(clipById('t1', 'clip-a')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('t1', 'clip-c')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('t2', 'clip-b')).toMatchObject({ startBeat: 10, endBeat: 14, loopOriginBeat: 10 });
        expect(laneB()?.trackId).toBe('t2');
        expect(laneB()?.points[0]?.beat).toBe(11);

        await undo();

        expect(clipById('t1', 'clip-a')).toMatchObject({ startBeat: 0, endBeat: 4 });
        expect(clipById('t1', 'clip-b')).toMatchObject({ startBeat: 4, endBeat: 8, loopOriginBeat: 4 });
        expect(clipById('t1', 'clip-c')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipsOn('t2')).toEqual([]);
        expect(laneB()?.trackId).toBe('t1');
        expect(laneB()?.points[0]?.beat).toBe(5);

        await redo();

        expect(clipById('t1', 'clip-a')).toMatchObject({ startBeat: 4, endBeat: 8 });
        expect(clipById('t1', 'clip-c')).toMatchObject({ startBeat: 8, endBeat: 12 });
        expect(clipById('t2', 'clip-b')).toMatchObject({ startBeat: 10, endBeat: 14, loopOriginBeat: 10 });
        expect(laneB()?.trackId).toBe('t2');
        expect(laneB()?.points[0]?.beat).toBe(11);
    });

    describe('guarded redo after undo', () => {
        const rippleMoveAction = {
            type: 'moveClips' as const,
            payload: {
                moves: [{ clipId: 'clip-1', trackId: 'track-1', startBeat: 20 }],
                ripple: true,
            },
        };

        function patchClipInStore(
            clipId: string,
            patch: { startBeat?: number; endBeat?: number; locked?: boolean }
        ): void {
            const current = trackStore.value;
            if (!current) {
                throw new Error('Expected current tracks');
            }
            trackStore.set({
                ...current,
                tracks: current.tracks.map((track) => ({
                    ...track,
                    clips: track.clips.map((clip) => (clip.id === clipId ? { ...clip, ...patch } : clip)),
                })),
            });
        }

        function deleteClipFromStore(clipId: string): void {
            const current = trackStore.value;
            if (!current) {
                throw new Error('Expected current tracks');
            }
            trackStore.set({
                ...current,
                tracks: current.tracks.map((track) => ({
                    ...track,
                    clips: track.clips.filter((clip) => clip.id !== clipId),
                })),
            });
        }

        async function rippleMoveAndUndo(): Promise<void> {
            expect(await executeAppActionBatch([rippleMoveAction], { source: 'prompt' })).toMatchObject({
                status: 'committed',
            });
            expect(clipById('track-1', 'clip-1')).toMatchObject({ trackId: 'track-1', startBeat: 20, endBeat: 28 });
            expect(clipById('track-1', 'clip-2')).toMatchObject({ startBeat: 4, endBeat: 8 });

            await undo();

            expect(clipById('track-1', 'clip-1')).toMatchObject({ startBeat: 2, endBeat: 10 });
            expect(clipById('track-1', 'clip-2')).toMatchObject({ startBeat: 12, endBeat: 16 });
            expect(undoHistoryStore.value?.future).toHaveLength(1);
        }

        it.each([
            { clipId: 'clip-1', patch: { startBeat: 6, endBeat: 14 } },
            { clipId: 'clip-2', patch: { startBeat: 14, endBeat: 18 } },
        ])('conflicts the redo and keeps a collaborator move of $clipId', async ({ clipId, patch }) => {
            await rippleMoveAndUndo();
            patchClipInStore(clipId, patch);
            const diverged = structuredClone(trackStore.value);
            const notificationsBefore = notifications.length;

            await redo();

            expect(trackStore.value).toEqual(diverged);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot redo') }),
            ]);
        });

        it.each(['clip-1', 'clip-2'])('conflicts the redo when a collaborator locks %s', async (clipId) => {
            await rippleMoveAndUndo();
            patchClipInStore(clipId, { locked: true });
            const diverged = structuredClone(trackStore.value);
            const notificationsBefore = notifications.length;

            await redo();

            expect(trackStore.value).toEqual(diverged);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot redo') }),
            ]);
        });

        it.each(['clip-1', 'clip-2'])('conflicts the redo when a collaborator deletes %s', async (clipId) => {
            await rippleMoveAndUndo();
            deleteClipFromStore(clipId);
            const diverged = structuredClone(trackStore.value);
            const notificationsBefore = notifications.length;

            await redo();

            expect(trackStore.value).toEqual(diverged);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot redo') }),
            ]);
        });

        it('reproduces the exact forward placements and clip-scoped automation on an uncontested redo', async () => {
            automationStore.set({
                lanes: [
                    createClipAutomationLane('lane-1', 'clip-1', 3, 0.5),
                    createClipAutomationLane('lane-2', 'clip-2', 13, 0.7),
                ],
            });
            expect(await executeAppActionBatch([rippleMoveAction], { source: 'prompt' })).toMatchObject({
                status: 'committed',
            });
            const forwardTracks = structuredClone(trackStore.value?.tracks);
            const forwardLanes = structuredClone(automationStore.value?.lanes);
            expect(clipById('track-1', 'clip-1')).toMatchObject({ startBeat: 20, endBeat: 28 });
            expect(clipById('track-1', 'clip-2')).toMatchObject({ startBeat: 4, endBeat: 8 });

            await undo();
            expect(clipById('track-1', 'clip-1')).toMatchObject({ startBeat: 2, endBeat: 10 });
            expect(clipById('track-1', 'clip-2')).toMatchObject({ startBeat: 12, endBeat: 16 });

            await redo();

            expect(trackStore.value?.tracks).toEqual(forwardTracks);
            expect(automationStore.value?.lanes).toEqual(forwardLanes);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(undoHistoryStore.value?.future).toHaveLength(0);
        });
    });
});
