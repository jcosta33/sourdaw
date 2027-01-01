import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Track, trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

type RootDocument = { tracks: { tracks: Track[] } };
type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

let notifications: NotifyPayload[] = [];
let unsubscribeNotifications: () => void = () => undefined;

function readRawClip() {
    flushAutomergeStorageWrites();
    return getCrdtDoc<RootDocument>('root')?.tracks.tracks[0]?.clips[0];
}

describe('clipStretch conflict guards and batch compensation', () => {
    beforeEach(() => {
        Container.clear();
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clipStretch conflict guards');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        const bus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeNotifications = bus.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        setNotificationEventBus(bus);
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'audio-1',
                    kind: 'audio',
                    clips: [
                        ClipDummy.create({
                            id: 'clip-1',
                            trackId: 'audio-1',
                            type: 'audio',
                            audioBufferId: 'buf-1',
                            startBeat: 0,
                            endBeat: 4,
                            stretchMode: 'off',
                            stretchRatio: 1,
                        }),
                    ],
                }),
            ],
            selectedTrackId: 'audio-1',
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        unsubscribeNotifications();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        Container.clear();
        removeCrdtDoc('root');
    });

    it('keeps both undo entries blocked when collaborator diverges stretch ratio on the same clip', async () => {
        await executeAppAction({
            type: 'setClipStretchMode',
            payload: { clipId: 'clip-1', mode: 'repitch' },
        });
        await executeAppAction({
            type: 'setClipStretchRatio',
            payload: { clipId: 'clip-1', ratio: 2 },
        });
        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.clips[0]!.stretchRatio = 1.5;
            },
        });
        trackStore.hydrate();

        const blocked = await undo({ stepOverConflicts: false });
        expect(blocked.headConsumed).toBe(false);
        expect(readRawClip()?.stretchRatio).toBe(1.5);
        expect(undoStore.value?.past).toHaveLength(2);

        const stepped = await undo();
        expect(stepped.headConsumed).toBe(false);
        expect(readRawClip()?.stretchRatio).toBe(1.5);
        expect(undoStore.value?.past).toHaveLength(2);
        expect(notifications[0]?.message).toContain('project state has changed');
    });

    it('steps over a conflicted fitClipToBeats onto an unaffected setClipStretchMode on a sibling clip', async () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'audio-1',
                    kind: 'audio',
                    clips: [
                        ClipDummy.create({
                            id: 'clip-1',
                            trackId: 'audio-1',
                            type: 'audio',
                            audioBufferId: 'buf-1',
                            startBeat: 0,
                            endBeat: 4,
                            stretchMode: 'off',
                            stretchRatio: 1,
                        }),
                        ClipDummy.create({
                            id: 'clip-2',
                            trackId: 'audio-1',
                            type: 'audio',
                            audioBufferId: 'buf-2',
                            startBeat: 8,
                            endBeat: 12,
                            stretchMode: 'off',
                            stretchRatio: 1,
                        }),
                    ],
                }),
            ],
            selectedTrackId: 'audio-1',
            ghostClips: [],
        });
        flushAutomergeStorageWrites();

        await executeAppAction({ type: 'setClipStretchMode', payload: { clipId: 'clip-1', mode: 'timestretch' } });
        await executeAppAction({ type: 'fitClipToBeats', payload: { clipId: 'clip-2', targetBeats: 8 } });

        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.clips[1]!.stretchRatio = 3;
            },
        });
        trackStore.hydrate();

        const result = await undo();
        expect(result.headConsumed).toBe(false);
        const clips = getCrdtDoc<RootDocument>('root')?.tracks.tracks[0]?.clips ?? [];
        expect(clips.find((clip) => clip.id === 'clip-1')?.stretchMode).toBe('off');
        expect(clips.find((clip) => clip.id === 'clip-2')?.stretchRatio).toBe(3);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(1);
    });

    it('commits valid stretch actions and refuses invalid ones cleanly under requireCompensation', async () => {
        const modeRes = await executeAppActionBatch(
            [{ type: 'setClipStretchMode', payload: { clipId: 'clip-1', mode: 'timestretch' } }],
            { requireCompensation: true }
        );
        expect(modeRes.status === 'rejected' ? modeRes.reason : modeRes.status).toBe('committed');

        const ratioRes = await executeAppActionBatch(
            [{ type: 'setClipStretchRatio', payload: { clipId: 'clip-1', ratio: 1.5 } }],
            { requireCompensation: true }
        );
        expect(ratioRes.status === 'rejected' ? ratioRes.reason : ratioRes.status).toBe('committed');

        const fitRes = await executeAppActionBatch(
            [{ type: 'fitClipToBeats', payload: { clipId: 'clip-1', targetBeats: 8 } }],
            { requireCompensation: true }
        );
        expect(fitRes.status === 'rejected' ? fitRes.reason : fitRes.status).toBe('committed');

        for (const [badAction, expectedReason] of [
            [
                { type: 'fitClipToBeats' as const, payload: { clipId: 'clip-1', targetBeats: 0 } },
                'The target length must be a finite, positive number of beats',
            ],
            [
                { type: 'setClipStretchRatio' as const, payload: { clipId: 'clip-1', ratio: Number.NaN } },
                'The stretch ratio must be a finite number',
            ],
            [
                { type: 'setClipStretchMode' as const, payload: { clipId: 'missing-clip', mode: 'repitch' as const } },
                'Clip "missing-clip" does not exist',
            ],
        ] as const) {
            const refused = await executeAppActionBatch([badAction], { requireCompensation: true });
            expect(refused.status).toBe('rejected');
            const reason = refused.status === 'rejected' ? refused.reason : '';
            expect(reason).toContain(expectedReason);
        }
    });

    it('conflicts on diverged redo for setClipStretchRatio without overwriting peer edits', async () => {
        await executeAppAction({ type: 'setClipStretchRatio', payload: { clipId: 'clip-1', ratio: 2 } });
        expect((await undo()).headConsumed).toBe(true);
        expect(readRawClip()?.stretchRatio).toBe(1);

        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.clips[0]!.stretchRatio = 3;
            },
        });
        trackStore.hydrate();

        await redo();
        expect(readRawClip()?.stretchRatio).toBe(3);
        expect(undoStore.value?.future).toHaveLength(1);
    });

    it('returns no-write for uncaptured invalid/missing calls, conflict for captured divergence, and conflict on recorded-history replay of a missing clip', () => {
        const handlers = getArrangementHandlers();
        const replayContext = { actions: [], actionIndex: 0, replaysRecordedHistory: true };

        expect(
            handlers.fitClipToBeats.execute({
                type: 'fitClipToBeats',
                payload: { clipId: 'clip-1', targetBeats: 0 },
            })
        ).toEqual({ status: 'no-write' });
        expect(
            handlers.fitClipToBeats.execute({
                type: 'fitClipToBeats',
                payload: { clipId: 'missing-clip', targetBeats: 8 },
            })
        ).toEqual({ status: 'no-write' });
        expect(
            handlers.fitClipToBeats.execute(
                { type: 'fitClipToBeats', payload: { clipId: 'missing-clip', targetBeats: 8 } },
                replayContext
            )
        ).toEqual({ status: 'conflict' });

        expect(
            handlers.setClipStretchMode.execute({
                type: 'setClipStretchMode',
                payload: { clipId: 'missing-clip', mode: 'timestretch' },
            })
        ).toEqual({ status: 'no-write' });
        expect(
            handlers.setClipStretchMode.execute(
                { type: 'setClipStretchMode', payload: { clipId: 'missing-clip', mode: 'timestretch' } },
                replayContext
            )
        ).toEqual({ status: 'conflict' });

        expect(
            handlers.setClipStretchRatio.execute({
                type: 'setClipStretchRatio',
                payload: { clipId: 'clip-1', ratio: Number.NaN },
            })
        ).toEqual({ status: 'no-write' });
        expect(
            handlers.setClipStretchRatio.execute(
                { type: 'setClipStretchRatio', payload: { clipId: 'missing-clip', ratio: 2 } },
                replayContext
            )
        ).toEqual({ status: 'conflict' });

        const capturedFit = { type: 'fitClipToBeats' as const, payload: { clipId: 'clip-1', targetBeats: 8 } };
        expect(handlers.fitClipToBeats.describe(capturedFit).inverseAction).not.toBeNull();
        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.clips[0]!.stretchRatio = 2;
            },
        });
        trackStore.hydrate();
        expect(handlers.fitClipToBeats.execute(capturedFit)).toEqual({ status: 'conflict' });
    });

    it('commits valid multi-action clipStretch batches editing the same clip without false sibling conflicts', async () => {
        const modeThenRatio = await executeAppActionBatch([
            { type: 'setClipStretchMode', payload: { clipId: 'clip-1', mode: 'repitch' } },
            { type: 'setClipStretchRatio', payload: { clipId: 'clip-1', ratio: 2 } },
        ]);
        expect(modeThenRatio.status).toBe('committed');
        expect(readRawClip()).toMatchObject({ stretchMode: 'repitch', stretchRatio: 2 });

        const modeThenFit = await executeAppActionBatch([
            { type: 'setClipStretchMode', payload: { clipId: 'clip-1', mode: 'timestretch' } },
            { type: 'fitClipToBeats', payload: { clipId: 'clip-1', targetBeats: 8 } },
        ]);
        expect(modeThenFit.status).toBe('committed');
        const fitted = readRawClip();
        expect(fitted?.stretchMode).toBe('timestretch');
        expect((fitted?.endBeat ?? 0) - (fitted?.startBeat ?? 0)).toBe(8);

        const ratioThenMode = await executeAppActionBatch([
            { type: 'setClipStretchRatio', payload: { clipId: 'clip-1', ratio: 1.5 } },
            { type: 'setClipStretchMode', payload: { clipId: 'clip-1', mode: 'repitch' } },
        ]);
        expect(ratioThenMode.status).toBe('committed');
        expect(readRawClip()).toMatchObject({ stretchRatio: 1.5, stretchMode: 'repitch' });
    });
});
