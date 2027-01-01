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
import { projectAudioLoopPassSegments } from '#/utils/audioSourceTime';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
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

let notifications: NotifyPayload[] = [];
let unsubscribeFromNotifications: () => void = () => undefined;

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

describe('handleMoveClip atomic integration', () => {
    beforeEach(() => {
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('move clip atomic integration');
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
        const clip = ClipDummy.create({
            id: 'clip-1',
            name: 'Verse Lead',
            trackId: 'track-1',
            startBeat: 2,
            endBeat: 10,
        });
        const source = TrackDummy.create({ id: 'track-1', name: 'Vocals', clips: [clip] });
        const destination = TrackDummy.create({ id: 'track-2', name: 'Comp', kind: 'audio', clips: [] });
        trackStore.set({ tracks: [source, destination], selectedTrackId: source.id, ghostClips: [] });
        automationStore.set({
            lanes: [
                {
                    id: 'lane-clip-gain',
                    trackId: 'track-1',
                    clipId: 'clip-1',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    points: [
                        { id: 'point-1', beat: 1, value: 0.25, curve: 'linear', tension: 0 },
                        { id: 'point-2', beat: 2, value: 0.75, curve: 'linear', tension: 0 },
                    ],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 1,
                },
            ],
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
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('moves a trimmed stretched audio loop without changing its physical source phase, including undo and redo', async () => {
        const source = ClipDummy.create({
            id: 'clip-1',
            trackId: 'track-1',
            startBeat: 6,
            endBeat: 14,
            audioOffsetBeats: 99,
            audioOffsetSeconds: -0.25,
            audioUnwrappedOffsetSeconds: 3.5,
            audioLoopStartSeconds: 1.5,
            audioLoopPassEntrySeconds: 4.5,
            audioLoopPassOriginBeat: 4,
            loopOriginBeat: 2,
            loopEnabled: true,
            loopLength: 4,
            stretchMode: 'timestretch',
            stretchRatio: 2,
        });
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) => (track.id === 'track-1' ? { ...track, clips: [source] } : track)),
        });

        const rawClip = () =>
            getCrdtDoc<{ tracks?: NonNullable<(typeof trackStore)['value']> }>('root')
                ?.tracks?.tracks.flatMap((track) => track.clips)
                .find((clip) => clip.id === 'clip-1');
        const projectedClip = () =>
            trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === 'clip-1');
        const expectedSource = {
            audioOffsetSeconds: -0.25,
            audioUnwrappedOffsetSeconds: 3.5,
            audioLoopStartSeconds: 1.5,
            audioLoopPassEntrySeconds: 4.5,
        };
        const expectPlacement = (
            startBeat: number,
            trackId: string,
            loopOriginBeat: number,
            passOriginBeat: number,
            persisted = true
        ) => {
            for (const clip of persisted ? [rawClip(), projectedClip()] : [projectedClip()]) {
                expect(clip).toMatchObject({
                    id: 'clip-1',
                    trackId,
                    startBeat,
                    endBeat: startBeat + 8,
                    ...expectedSource,
                    loopOriginBeat,
                    audioLoopPassOriginBeat: passOriginBeat,
                });
            }
        };
        const expectSourcePhase = () => {
            const clip = projectedClip()!;
            // The first trimmed pass retains its signed entry until the wrap;
            // subsequent head and wrap windows read the distinct stored seconds.
            // The project clock changes from 120 to 60 BPM at beat 12.
            const secondsAtBeat = (beat: number) => (beat <= 12 ? beat / 2 : 6 + beat - 12);
            const windows = [clip.startBeat, clip.startBeat + 4].flatMap((iterationStartBeat) =>
                projectAudioLoopPassSegments({
                    clip,
                    loopLengthBeats: 4,
                    iterationStartBeat,
                    iterationEndBeat: iterationStartBeat + 4,
                    stretchRatio: 2,
                    tempoAtClipStart: clip.startBeat < 12 ? 120 : 60,
                    secondsAtBeat,
                }).map((part) => [iterationStartBeat + part.startOffsetBeats, part.sourceStartSeconds])
            );
            expect(windows).toEqual([
                [clip.startBeat, -0.25],
                [clip.startBeat + 2, 4.5],
                [clip.startBeat + 4, 1.5],
                [clip.startBeat + 6, 4.5],
            ]);
        };

        expectPlacement(6, 'track-1', 2, 4, false);
        expectSourcePhase();
        expect(
            await executeAppActionBatch(
                [{ type: 'moveClip', payload: { clipId: 'clip-1', trackId: 'track-2', startBeat: 16 } }],
                { source: 'manual', requireCompensation: true }
            )
        ).toMatchObject({ status: 'committed' });
        expectPlacement(16, 'track-2', 12, 14);
        expectSourcePhase();

        await undo();
        expectPlacement(6, 'track-1', 2, 4);
        expectSourcePhase();
        await redo();
        expectPlacement(16, 'track-2', 12, 14);
        expectSourcePhase();
    });

    it('keeps absent source-clock fields absent on an ordinary move', async () => {
        expect(
            await executeAppActionBatch(
                [{ type: 'moveClip', payload: { clipId: 'clip-1', trackId: 'track-2', startBeat: 16 } }],
                { source: 'manual', requireCompensation: true }
            )
        ).toMatchObject({ status: 'committed' });
        const projected = trackStore.value?.tracks[1]?.clips[0];
        const raw = getCrdtDoc<{ tracks?: NonNullable<(typeof trackStore)['value']> }>('root')?.tracks?.tracks[1]
            ?.clips[0];
        for (const clip of [projected, raw]) {
            expect(clip).toBeDefined();
            expect(Object.hasOwn(clip!, 'audioOffsetSeconds')).toBe(false);
            expect(Object.hasOwn(clip!, 'audioUnwrappedOffsetSeconds')).toBe(false);
            expect(Object.hasOwn(clip!, 'audioLoopStartSeconds')).toBe(false);
            expect(Object.hasOwn(clip!, 'audioLoopPassEntrySeconds')).toBe(false);
            expect(Object.hasOwn(clip!, 'audioLoopPassOriginBeat')).toBe(false);
        }
    });

    it('retains three-clip order and exact material through a same-track move, undo and redo', async () => {
        const state = trackStore.value;
        const source = state?.tracks.find((track) => track.id === 'track-1');
        const original = source?.clips[0];
        if (!state || !source || !original) {
            throw new Error('Expected the seeded move source');
        }
        const left = ClipDummy.create({ id: 'left', trackId: source.id, startBeat: 0, endBeat: 2 });
        const right = ClipDummy.create({ id: 'right', trackId: source.id, startBeat: 10, endBeat: 14 });
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) =>
                track.id === source.id ? { ...track, clips: [left, original, right] } : track
            ),
        });
        const before = structuredClone(trackStore.value?.tracks);
        const automationBefore = structuredClone(automationStore.value);
        const changed = before?.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
                clip.id === original.id ? { ...clip, startBeat: 16, endBeat: 24 } : clip
            ),
        }));

        expect(
            await executeAppActionBatch(
                [{ type: 'moveClip', payload: { clipId: original.id, trackId: source.id, startBeat: 16 } }],
                { source: 'manual', requireCompensation: true }
            )
        ).toMatchObject({ status: 'committed' });
        expect(trackStore.value?.tracks).toEqual(changed);
        const automationChanged = structuredClone(automationStore.value);
        for (let cycle = 0; cycle < 2; cycle += 1) {
            await undo();
            expect(trackStore.value?.tracks).toEqual(before);
            expect(automationStore.value).toEqual(automationBefore);
            await redo();
            expect(trackStore.value?.tracks).toEqual(changed);
            expect(automationStore.value).toEqual(automationChanged);
        }
    });

    it('commits atomically and round-trips exact track membership and geometry through undo and redo', async () => {
        const action = {
            type: 'moveClip' as const,
            payload: { clipId: 'clip-1', trackId: 'track-2', startBeat: 16 },
        };

        expect(await executeAppActionBatch([action], { source: 'prompt', requireCompensation: true })).toMatchObject({
            status: 'committed',
        });
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-1')?.clips).toEqual([]);
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-2')?.clips[0]).toMatchObject({
            id: 'clip-1',
            trackId: 'track-2',
            startBeat: 16,
            endBeat: 24,
        });
        expect(automationStore.value?.lanes[0]).toMatchObject({
            id: 'lane-clip-gain',
            trackId: 'track-2',
            points: [{ beat: 15 }, { beat: 16 }],
        });

        await undo();
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-2')?.clips).toEqual([]);
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-1')?.clips[0]).toMatchObject({
            id: 'clip-1',
            trackId: 'track-1',
            startBeat: 2,
            endBeat: 10,
        });
        expect(automationStore.value?.lanes[0]).toMatchObject({
            trackId: 'track-1',
            points: [{ beat: 1 }, { beat: 2 }],
        });

        await redo();
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-1')?.clips).toEqual([]);
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-2')?.clips[0]).toMatchObject({
            id: 'clip-1',
            trackId: 'track-2',
            startBeat: 16,
            endBeat: 24,
        });
        expect(automationStore.value?.lanes[0]).toMatchObject({
            trackId: 'track-2',
            points: [{ beat: 15 }, { beat: 16 }],
        });
    });

    it('losslessly restores automation points that collide at the timeline origin', async () => {
        const action = {
            type: 'moveClip' as const,
            payload: { clipId: 'clip-1', trackId: 'track-2', startBeat: 0 },
        };

        await executeAppActionBatch([action], { source: 'prompt', requireCompensation: true });
        expect(automationStore.value?.lanes[0]).toMatchObject({
            trackId: 'track-2',
            points: [{ beat: 0 }, { beat: 0 }],
        });

        await undo();
        expect(automationStore.value?.lanes[0]).toMatchObject({
            trackId: 'track-1',
            points: [{ beat: 1 }, { beat: 2 }],
        });

        await redo();
        expect(automationStore.value?.lanes[0]).toMatchObject({
            trackId: 'track-2',
            points: [{ beat: 0 }, { beat: 0 }],
        });
    });

    it('keeps the undo entry and moved state when clip automation changed externally', async () => {
        const action = {
            type: 'moveClip' as const,
            payload: { clipId: 'clip-1', trackId: 'track-2', startBeat: 16 },
        };
        await executeAppActionBatch([action], { source: 'prompt', requireCompensation: true });
        expect(notifications).toEqual([]);
        const recordedLabels = undoHistoryStore.value?.past.map((entry) => entry.label);
        expect(recordedLabels).toEqual(['Move clip "Verse Lead" to track "Comp" at 5.1.1']);

        const movedLane = automationStore.value!.lanes[0]!;
        automationStore.set({
            lanes: [{ ...movedLane, points: [{ ...movedLane.points[0]!, value: 0.9 }, movedLane.points[1]!] }],
        });

        await undo();

        expect(trackStore.value?.tracks.find((track) => track.id === 'track-2')?.clips[0]?.startBeat).toBe(16);
        expect(automationStore.value?.lanes[0]).toMatchObject({
            trackId: 'track-2',
            points: [
                { beat: 15, value: 0.9 },
                { beat: 16, value: 0.75 },
            ],
        });
        expect(notifications).toEqual([
            {
                message: 'Cannot undo "Move clip "Verse Lead" to track "Comp" at 5.1.1": project state has changed',
                level: 'warning',
            },
        ]);
    });

    it('returns a legacy misplaced clip to its incompatible host when the rescue move is undone', async () => {
        // A project saved before the placement rule can hold an audio clip on a
        // MIDI track. The rescue move forward is legal (the audio target is
        // compatible), but its undo replays the move back onto the MIDI host —
        // a placement the forward guard refuses. The replay must return the
        // document to the state it actually held; refusing it would retain the
        // undo head in conflict and break every later Cmd+Z.
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    name: 'Vocals',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({
                            id: 'clip-1',
                            type: 'audio',
                            trackId: 'track-1',
                            startBeat: 2,
                            endBeat: 10,
                        }),
                    ],
                }),
                TrackDummy.create({ id: 'track-2', name: 'Comp', kind: 'audio', clips: [] }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const action = {
            type: 'moveClip' as const,
            payload: { clipId: 'clip-1', trackId: 'track-2', startBeat: 16 },
        };
        expect(await executeAppActionBatch([action], { source: 'prompt', requireCompensation: true })).toMatchObject({
            status: 'committed',
        });
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-1')?.clips).toEqual([]);

        await undo();

        expect(trackStore.value?.tracks.find((track) => track.id === 'track-2')?.clips).toEqual([]);
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-1')?.clips[0]).toMatchObject({
            id: 'clip-1',
            trackId: 'track-1',
            startBeat: 2,
            endBeat: 10,
        });
        // The head was consumed, not retained in conflict: no refusal notice,
        // and the entry moved to the redo stack.
        expect(notifications).toEqual([]);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
    });

    it('commits an ordinary same-host retime of a legacy misplaced clip', async () => {
        // A pre-placement-rule project can hold an audio clip on a MIDI track.
        // Retiming it on that same host changes no placement — the host is
        // whatever the document already holds — so the compatibility rule has
        // nothing to govern and the move must commit like any other retime.
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    name: 'Vocals',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({
                            id: 'clip-1',
                            type: 'audio',
                            trackId: 'track-1',
                            startBeat: 2,
                            endBeat: 10,
                        }),
                    ],
                }),
                TrackDummy.create({ id: 'track-2', name: 'Comp', kind: 'audio', clips: [] }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const action = {
            type: 'moveClip' as const,
            payload: { clipId: 'clip-1', trackId: 'track-1', startBeat: 8 },
        };
        expect(await executeAppActionBatch([action], { source: 'prompt', requireCompensation: true })).toMatchObject({
            status: 'committed',
        });

        const host = trackStore.value?.tracks.find((track) => track.id === 'track-1');
        expect(host?.clips).toHaveLength(1);
        expect(host?.clips[0]).toMatchObject({ id: 'clip-1', trackId: 'track-1', startBeat: 8, endBeat: 16 });
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-2')?.clips).toEqual([]);
    });

    it('restores a legacy misplaced clip through the multi-clip move inverse without stranding it', async () => {
        // The multi-clip inverse replays every moved clip through moveClip.
        // One legacy clip (audio on a MIDI track) rides along with an ordinary
        // one: the replay must return both to where the document actually
        // held them, not strand the legacy clip on the rescue target while
        // reporting the restore as written.
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    name: 'Vocals',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({
                            id: 'clip-1',
                            type: 'audio',
                            trackId: 'track-1',
                            startBeat: 2,
                            endBeat: 10,
                        }),
                    ],
                }),
                TrackDummy.create({
                    id: 'track-2',
                    name: 'Comp',
                    kind: 'audio',
                    clips: [ClipDummy.create({ id: 'clip-2', trackId: 'track-2', startBeat: 2, endBeat: 10 })],
                }),
                TrackDummy.create({ id: 'track-3', name: 'Stack', kind: 'audio', clips: [] }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const action = {
            type: 'moveClips' as const,
            payload: {
                moves: [
                    { clipId: 'clip-1', trackId: 'track-2', startBeat: 16 },
                    { clipId: 'clip-2', trackId: 'track-3', startBeat: 16 },
                ],
                ripple: false,
            },
        };
        // `moveClips` is not abort-compensated, so the batch is not atomic.
        expect(await executeAppActionBatch([action], { source: 'prompt' })).toMatchObject({
            status: 'committed',
        });

        await undo();

        expect(trackStore.value?.tracks.find((track) => track.id === 'track-1')?.clips[0]).toMatchObject({
            id: 'clip-1',
            trackId: 'track-1',
            startBeat: 2,
            endBeat: 10,
        });
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-2')?.clips[0]).toMatchObject({
            id: 'clip-2',
            trackId: 'track-2',
            startBeat: 2,
            endBeat: 10,
        });
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-3')?.clips).toEqual([]);
        expect(notifications).toEqual([]);
    });
});
