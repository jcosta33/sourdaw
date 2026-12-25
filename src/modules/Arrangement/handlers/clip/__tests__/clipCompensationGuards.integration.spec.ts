import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    getMacroHandlers,
    isAppActionConflictError,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip } from '../../../models/Track';
import { updateClip } from '../../../repositories/track/updateClip';
import { lockClip } from '../../../useCases/clipEditing/lockClip';
import { muteClip } from '../../../useCases/clipEditing/muteClip';
import { nudgeClip } from '../../../useCases/clipEditing/nudgeClip';
import { renameClip } from '../../../useCases/clipEditing/renameClip';
import { setClipColor } from '../../../useCases/clipEditing/setClipColor';
import { setClipFade } from '../../../useCases/clipEditing/setClipFade';
import { slipClipContent } from '../../../useCases/clipEditing/slipClipContent';
import { trimClipEnd } from '../../../useCases/clipEditing/trimClipEnd';
import { trimClipStart } from '../../../useCases/clipEditing/trimClipStart';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type GuardCase = {
    type: AppAction['type'];
    seed: Partial<Clip>;
    action: AppAction;
    /** The value the action writes, read back from the live clip. */
    read: (clip: Clip) => unknown;
    before: unknown;
    after: unknown;
    /** A foreign write of the same field, after the action committed. */
    foreignWrite: () => void;
    foreign: unknown;
    /** A foreign write made while the action is undone, when `foreignWrite` would leave the undone state as it is. */
    foreignWriteWhileUndone?: () => void;
    /** The expected-state keys the action's recorded inverse carries. */
    expectedKeys: string[];
    /** A value with two states: a peer's write of the other state equals the value undo or redo would write. */
    twoState?: true;
};

const cases: GuardCase[] = [
    {
        type: 'renameClip',
        seed: { name: 'Original' },
        action: { type: 'renameClip', payload: { clipId: 'clip-1', name: 'Renamed' } },
        read: (clip) => clip.name,
        before: 'Original',
        after: 'Renamed',
        foreignWrite: () => renameClip('clip-1', 'Foreign'),
        foreign: 'Foreign',
        expectedKeys: ['expectedName'],
    },
    {
        type: 'trimClipEnd',
        seed: { startBeat: 0, endBeat: 8 },
        action: { type: 'trimClipEnd', payload: { clipId: 'clip-1', newEndBeat: 6 } },
        read: (clip) => clip.endBeat,
        before: 8,
        after: 6,
        foreignWrite: () => trimClipEnd('clip-1', 5),
        foreign: 5,
        expectedKeys: ['expectedEndBeat'],
    },
    {
        type: 'trimClipStart',
        // A trim always stores both offsets, so the exact-state comparison starts from clips that hold them.
        seed: { type: 'midi', startBeat: 0, endBeat: 8, audioOffsetBeats: 0, midiOffsetBeats: 0 },
        action: { type: 'trimClipStart', payload: { clipId: 'clip-1', newStartBeat: 2 } },
        read: (clip) => clip.startBeat,
        before: 0,
        after: 2,
        foreignWrite: () => trimClipStart('clip-1', 1),
        foreign: 1,
        expectedKeys: ['expectedStartBeat', 'expectedMidiOffsetBeats', 'expectedLoopOriginBeat'],
    },
    {
        type: 'nudgeClip',
        seed: { startBeat: 0, endBeat: 8 },
        action: { type: 'nudgeClip', payload: { clipId: 'clip-1', beats: 2 } },
        read: (clip) => clip.startBeat,
        before: 0,
        after: 2,
        foreignWrite: () => nudgeClip('clip-1', 1),
        foreign: 3,
        expectedKeys: ['expectedStartBeat', 'expectedPlacement'],
    },
    {
        type: 'slipClipContent',
        seed: { type: 'midi', startBeat: 0, endBeat: 8, midiOffsetBeats: 0 },
        action: { type: 'slipClipContent', payload: { clipId: 'clip-1', clipType: 'midi', offset: 1 } },
        read: (clip) => clip.midiOffsetBeats,
        before: 0,
        after: 1,
        foreignWrite: () => slipClipContent('clip-1', 'midi', 3),
        foreign: 3,
        expectedKeys: ['expectedOffset', 'expectedLoopOriginBeat'],
    },
    {
        type: 'muteClip',
        seed: { muted: false },
        action: { type: 'muteClip', payload: { clipId: 'clip-1', muted: true } },
        read: (clip) => clip.muted,
        before: false,
        after: true,
        foreignWrite: () => muteClip('clip-1', false),
        foreignWriteWhileUndone: () => muteClip('clip-1', true),
        foreign: false,
        expectedKeys: ['expectedMuted'],
        twoState: true,
    },
    {
        type: 'setClipColor',
        seed: { color: '#ff0000' },
        action: { type: 'setClipColor', payload: { clipId: 'clip-1', color: '#00ff00' } },
        read: (clip) => clip.color,
        before: '#ff0000',
        after: '#00ff00',
        foreignWrite: () => setClipColor('clip-1', '#0000ff'),
        foreign: '#0000ff',
        expectedKeys: ['expectedColor'],
    },
    {
        type: 'setClipFade',
        seed: { fadeInBeats: 0, fadeOutBeats: 0 },
        action: { type: 'setClipFade', payload: { clipId: 'clip-1', fadeInBeats: 1, fadeOutBeats: 2 } },
        read: (clip) => ({ in: clip.fadeInBeats, out: clip.fadeOutBeats }),
        before: { in: 0, out: 0 },
        after: { in: 1, out: 2 },
        foreignWrite: () => setClipFade('clip-1', 3, 3),
        foreign: { in: 3, out: 3 },
        expectedKeys: ['expectedFadeInBeats', 'expectedFadeOutBeats'],
    },
    {
        type: 'lockClip',
        seed: { locked: false },
        action: { type: 'lockClip', payload: { clipId: 'clip-1', locked: true } },
        read: (clip) => clip.locked,
        before: false,
        after: true,
        foreignWrite: () => lockClip('clip-1', false),
        foreignWriteWhileUndone: () => lockClip('clip-1', true),
        foreign: false,
        expectedKeys: ['expectedLocked'],
        twoState: true,
    },
];

const compensationRefusal = (type: string) => `Action compensation is not guarded inside an atomic batch: ${type}`;

let notifications: NotifyPayload[] = [];
let unsubscribeFromNotifications: () => void = () => undefined;

function currentClip(): Clip {
    const clip = trackStore.value?.tracks[0]?.clips[0];
    if (!clip) {
        throw new Error('Expected clip fixture');
    }
    return clip;
}

function seedClip(overrides: Partial<Clip>): void {
    const clip = ClipDummy.create({ id: 'clip-1', trackId: 'track-1', ...overrides });
    const track = TrackDummy.create({ id: 'track-1', clips: [clip] });
    trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    flushAutomergeStorageWrites();
}

type DescribableHandler = {
    describe: (action: AppAction, context?: unknown) => { inverseAction?: AppAction | null };
};

function isDescribableHandler(value: unknown): value is DescribableHandler {
    return typeof value === 'object' && value !== null && 'describe' in value && typeof value.describe === 'function';
}

function registerHandlers(describeOverride?: { type: AppAction['type']; strip: string[] }): void {
    clearHandlerRegistry();
    const handlers = getArrangementHandlers();
    if (!describeOverride) {
        registerHandlerMap(handlers);
    } else {
        const handlersByType: Record<string, unknown> = handlers;
        const original = handlersByType[describeOverride.type];
        if (!isDescribableHandler(original)) {
            throw new Error(`Expected a handler with describe for ${describeOverride.type}`);
        }
        const unguarded = {
            ...original,
            describe: (action: AppAction, context?: unknown) => {
                const description = original.describe(action, context);
                const inverse = description.inverseAction;
                if (!inverse) {
                    return description;
                }
                if (inverse.payload === undefined) {
                    throw new Error('Expected the recorded inverse to carry a payload');
                }
                const payload = Object.fromEntries(
                    Object.entries(inverse.payload).filter(([key]) => !describeOverride.strip.includes(key))
                );
                return { ...description, inverseAction: { ...inverse, payload } };
            },
        };
        registerHandlerMap({ ...handlers, [describeOverride.type]: unguarded });
    }
    registerHandlerMap(getMacroHandlers());
}

describe('clip edit compensation guards', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clip compensation guards integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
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
        transportStore.set({ ...defaultTransportState, isPlaying: false, isRecording: false });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        Container.clear();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automationStore.set({ lanes: [] });
        transportStore.set(defaultTransportState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    describe.each(cases)('$type', (guard) => {
        it('commits in an atomic compensated batch and undo restores the exact prior clip', async () => {
            registerHandlers();
            seedClip(guard.seed);
            const prior = structuredClone(currentClip());

            const result = await executeAppActionBatch([guard.action], { source: 'prompt', requireCompensation: true });

            expect(result.status).toBe('committed');
            expect(guard.read(currentClip())).toEqual(guard.after);

            await undo();
            expect(currentClip()).toEqual(prior);
            expect(guard.read(currentClip())).toEqual(guard.before);
        });

        it('redoes the new value after an undo', async () => {
            registerHandlers();
            seedClip(guard.seed);
            await executeAppActionBatch([guard.action], { source: 'prompt', requireCompensation: true });
            await undo();

            await redo();

            expect(guard.read(currentClip())).toEqual(guard.after);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(0);
        });

        it('stays refused when the recorded inverse carries no expected state', async () => {
            registerHandlers({ type: guard.type, strip: guard.expectedKeys });
            seedClip(guard.seed);
            const prior = structuredClone(currentClip());

            const result = await executeAppActionBatch([guard.action], { source: 'prompt', requireCompensation: true });

            expect(result).toMatchObject({ status: 'rejected', reason: compensationRefusal(guard.type) });
            expect(currentClip()).toEqual(prior);
        });
    });

    describe.each(cases.filter((guard) => guard.twoState !== true))('$type', (guard) => {
        it('refuses the undo and keeps a foreign edit of the same field', async () => {
            registerHandlers();
            seedClip(guard.seed);
            await executeAppActionBatch([guard.action], { source: 'prompt', requireCompensation: true });
            guard.foreignWrite();
            expect(guard.read(currentClip())).toEqual(guard.foreign);
            const notificationsBefore = notifications.length;

            await undo();

            expect(guard.read(currentClip())).toEqual(guard.foreign);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot undo') }),
            ]);
        });

        it('refuses the redo and keeps a foreign edit made while undone', async () => {
            registerHandlers();
            seedClip(guard.seed);
            await executeAppActionBatch([guard.action], { source: 'prompt', requireCompensation: true });
            await undo();
            (guard.foreignWriteWhileUndone ?? guard.foreignWrite)();
            const diverged = structuredClone(currentClip());
            const notificationsBefore = notifications.length;

            await redo();

            expect(currentClip()).toEqual(diverged);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(1);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot redo') }),
            ]);
        });
    });

    describe('each side of a fade guards its own undo and redo', () => {
        const fadeSeed = { fadeInBeats: 0, fadeOutBeats: 0 };
        const fade: AppAction = {
            type: 'setClipFade',
            payload: { clipId: 'clip-1', fadeInBeats: 1, fadeOutBeats: 2 },
        };
        const sides = [
            {
                side: 'fade-in',
                whileDone: () => setClipFade('clip-1', 3, 2),
                whileUndone: () => setClipFade('clip-1', 3, 0),
            },
            {
                side: 'fade-out',
                whileDone: () => setClipFade('clip-1', 1, 3),
                whileUndone: () => setClipFade('clip-1', 0, 3),
            },
        ];

        it.each(sides)('refuses the undo after a divergent $side edit alone', async ({ whileDone }) => {
            registerHandlers();
            seedClip(fadeSeed);
            await executeAppActionBatch([fade], { source: 'prompt', requireCompensation: true });
            whileDone();
            const diverged = structuredClone(currentClip());

            await undo();

            expect(currentClip()).toEqual(diverged);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(0);
        });

        it.each(sides)('refuses the redo after a divergent $side edit alone while undone', async ({ whileUndone }) => {
            registerHandlers();
            seedClip(fadeSeed);
            await executeAppActionBatch([fade], { source: 'prompt', requireCompensation: true });
            await undo();
            whileUndone();
            const diverged = structuredClone(currentClip());

            await redo();

            expect(currentClip()).toEqual(diverged);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(1);
        });
    });

    describe('a recorded slip carries its own guard before anything runs', () => {
        const slipExpecting = (expectedOffset: number): AppAction => ({
            type: 'slipClipContent',
            payload: { clipId: 'clip-1', clipType: 'midi', offset: 2, expectedOffset },
        });

        async function runWithAuthorizationCount(
            action: AppAction
        ): Promise<{ status: string; authorizations: number }> {
            registerHandlers();
            seedClip({ type: 'midi', startBeat: 0, endBeat: 8, audioOffsetBeats: 0, midiOffsetBeats: 0 });
            let authorizations = 0;
            const result = await executeAppActionBatch([action], {
                source: 'prompt',
                authorizeFirstHandler: () => {
                    authorizations += 1;
                    return null;
                },
            });
            return { status: result.status, authorizations };
        }

        it('refuses a stale expected offset at validation, before the first handler is authorized to execute', async () => {
            const held = await runWithAuthorizationCount(slipExpecting(0));
            const stale = await runWithAuthorizationCount(slipExpecting(5));

            expect(held).toEqual({ status: 'committed', authorizations: 1 });
            expect(stale).toEqual({ status: 'conflicted', authorizations: 0 });
        });
    });

    describe('a MIDI trim of the start guards the offset it leaves', () => {
        const midiSeed: Partial<Clip> = {
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
            audioOffsetBeats: 0,
            midiOffsetBeats: 0,
        };
        const trimBatch: AppAction[] = [{ type: 'trimClipStart', payload: { clipId: 'clip-1', newStartBeat: 2 } }];

        it('refuses the undo and keeps a peer slip made after the trim', async () => {
            registerHandlers();
            seedClip(midiSeed);
            await executeAppActionBatch(trimBatch, { source: 'prompt', requireCompensation: true });
            slipClipContent('clip-1', 'midi', 5);
            const diverged = structuredClone(currentClip());
            const notificationsBefore = notifications.length;

            await undo();

            expect(currentClip()).toEqual(diverged);
            expect(currentClip().midiOffsetBeats).toBe(5);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot undo') }),
            ]);
        });

        it('refuses the redo and keeps a peer slip made while undone', async () => {
            registerHandlers();
            seedClip(midiSeed);
            await executeAppActionBatch(trimBatch, { source: 'prompt', requireCompensation: true });
            await undo();
            slipClipContent('clip-1', 'midi', 5);
            const diverged = structuredClone(currentClip());
            const notificationsBefore = notifications.length;

            await redo();

            expect(currentClip()).toEqual(diverged);
            expect(currentClip().midiOffsetBeats).toBe(5);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(1);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot redo') }),
            ]);
        });
    });

    describe('a MIDI trim of the start guards the loop anchor it writes', () => {
        const midiSeed: Partial<Clip> = {
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
            audioOffsetBeats: 0,
            midiOffsetBeats: 0,
        };
        const trimBatch: AppAction[] = [{ type: 'trimClipStart', payload: { clipId: 'clip-1', newStartBeat: 2 } }];
        const peerAnchor = () => updateClip('clip-1', (clip) => ({ ...clip, loopEnabled: true, loopOriginBeat: 1 }));

        it('refuses the undo and keeps a loop anchor a peer set after the trim', async () => {
            registerHandlers();
            seedClip(midiSeed);
            await executeAppActionBatch(trimBatch, { source: 'prompt', requireCompensation: true });
            peerAnchor();
            const diverged = structuredClone(currentClip());
            const notificationsBefore = notifications.length;

            await undo();

            expect(currentClip()).toEqual(diverged);
            expect(currentClip().loopOriginBeat).toBe(1);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot undo') }),
            ]);
        });

        it('refuses the undo and keeps a peer change of an anchor the trim minted', async () => {
            registerHandlers();
            seedClip({ ...midiSeed, loopEnabled: true });
            await executeAppActionBatch(trimBatch, { source: 'prompt', requireCompensation: true });
            expect(currentClip().loopOriginBeat).toBe(0);
            updateClip('clip-1', (clip) => ({ ...clip, loopOriginBeat: 1.5 }));
            const diverged = structuredClone(currentClip());

            await undo();

            expect(currentClip()).toEqual(diverged);
            expect(undoStore.value?.past).toHaveLength(1);
        });

        it('refuses the redo and keeps a loop anchor a peer set while undone', async () => {
            registerHandlers();
            seedClip(midiSeed);
            await executeAppActionBatch(trimBatch, { source: 'prompt', requireCompensation: true });
            await undo();
            peerAnchor();
            const diverged = structuredClone(currentClip());
            const notificationsBefore = notifications.length;

            await redo();

            expect(currentClip()).toEqual(diverged);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(1);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot redo') }),
            ]);
        });

        it('redoes the exact anchor it recorded instead of minting one from a loop a peer turned on', async () => {
            registerHandlers();
            seedClip(midiSeed);
            await executeAppActionBatch(trimBatch, { source: 'prompt', requireCompensation: true });
            expect(currentClip()).not.toHaveProperty('loopOriginBeat');
            await undo();
            updateClip('clip-1', (clip) => ({ ...clip, loopEnabled: true }));

            await redo();

            expect(currentClip().startBeat).toBe(2);
            expect(currentClip()).not.toHaveProperty('loopOriginBeat');
            expect(notifications).toEqual([]);
        });

        it('replays an entry recorded without the anchor expectation as it always did', async () => {
            registerHandlers();
            seedClip({ ...midiSeed, startBeat: 2, midiOffsetBeats: 2, audioOffsetBeats: 2 });
            updateClip('clip-1', (clip) => ({ ...clip, loopEnabled: true, loopOriginBeat: 1 }));

            await executeAppAction(
                {
                    type: 'trimClipStart',
                    payload: {
                        clipId: 'clip-1',
                        newStartBeat: 0,
                        loopOriginBeat: null,
                        midiOffsetBeats: 0,
                        expectedStartBeat: 2,
                        expectedMidiOffsetBeats: 2,
                    },
                },
                { source: 'prompt' }
            );

            expect(currentClip().startBeat).toBe(0);
            expect(currentClip().midiOffsetBeats).toBe(0);
            expect(currentClip()).not.toHaveProperty('loopOriginBeat');
        });
    });

    describe('a nudge guards and restores the clip-scoped automation it moves', () => {
        const clipLane = (points: { id: string; beat: number }[]) => ({
            id: 'lane-clip-gain',
            trackId: 'track-1',
            clipId: 'clip-1',
            parameterId: 'gain',
            parameterName: 'Gain',
            points: points.map((point) => ({ ...point, value: 0.5, curve: 'linear' as const, tension: 0 })),
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        });
        const seedLane = (points: { id: string; beat: number }[]) => automationStore.set({ lanes: [clipLane(points)] });
        const laneBeats = () => automationStore.value?.lanes[0]?.points.map((point) => point.beat);
        const nudge = (beats: number): AppAction[] => [{ type: 'nudgeClip', payload: { clipId: 'clip-1', beats } }];
        const peerPoint = () =>
            automationStore.set({
                lanes: [
                    clipLane([
                        ...(automationStore.value?.lanes[0]?.points ?? []).map((point) => ({
                            id: point.id ?? 'seeded-point',
                            beat: point.beat,
                        })),
                        { id: 'peer-point', beat: 3 },
                    ]),
                ],
            });

        it('restores a fractional point exactly on every undo and redo', async () => {
            registerHandlers();
            seedClip({ startBeat: 0, endBeat: 8 });
            seedLane([{ id: 'p1', beat: 0.1 }]);

            await executeAppActionBatch(nudge(0.2), { source: 'prompt', requireCompensation: true });
            expect(laneBeats()).toEqual([0.1 + 0.2]);

            await undo();
            expect(laneBeats()).toEqual([0.1]);
            await redo();
            expect(laneBeats()).toEqual([0.1 + 0.2]);
            await undo();
            expect(laneBeats()).toEqual([0.1]);
            expect(notifications).toEqual([]);
        });

        it('restores a point the forward nudge clamped to beat 0', async () => {
            registerHandlers();
            seedClip({ startBeat: 1, endBeat: 9 });
            seedLane([
                { id: 'p1', beat: 0.5 },
                { id: 'p2', beat: 1.25 },
            ]);

            await executeAppActionBatch(nudge(-2), { source: 'prompt', requireCompensation: true });
            expect(laneBeats()).toEqual([0, 0.25]);

            await undo();
            expect(laneBeats()).toEqual([0.5, 1.25]);
            await redo();
            expect(laneBeats()).toEqual([0, 0.25]);
        });

        it('refuses the undo and keeps a point a peer added after the nudge', async () => {
            registerHandlers();
            seedClip({ startBeat: 0, endBeat: 8 });
            seedLane([{ id: 'p1', beat: 1 }]);
            await executeAppActionBatch(nudge(2), { source: 'prompt', requireCompensation: true });
            peerPoint();
            const diverged = structuredClone(automationStore.value);
            const notificationsBefore = notifications.length;

            await undo();

            expect(automationStore.value).toEqual(diverged);
            expect(currentClip().startBeat).toBe(2);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot undo') }),
            ]);
        });

        it('refuses the redo and keeps a point a peer added while undone', async () => {
            registerHandlers();
            seedClip({ startBeat: 0, endBeat: 8 });
            seedLane([{ id: 'p1', beat: 1 }]);
            await executeAppActionBatch(nudge(2), { source: 'prompt', requireCompensation: true });
            await undo();
            peerPoint();
            const diverged = structuredClone(automationStore.value);
            const notificationsBefore = notifications.length;

            await redo();

            expect(automationStore.value).toEqual(diverged);
            expect(currentClip().startBeat).toBe(0);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(1);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot redo') }),
            ]);
        });

        it('shifts the automation relatively for an entry recorded without the automation expectation', async () => {
            registerHandlers();
            seedClip({ startBeat: 2, endBeat: 10 });
            seedLane([{ id: 'p1', beat: 3 }]);

            await executeAppAction(
                {
                    type: 'nudgeClip',
                    payload: {
                        clipId: 'clip-1',
                        beats: -2,
                        expectedPlacement: { startBeat: 2, endBeat: 10 },
                        placement: { startBeat: 0, endBeat: 8 },
                    },
                },
                { source: 'prompt' }
            );

            expect(currentClip().startBeat).toBe(0);
            expect(laneBeats()).toEqual([1]);
        });
    });

    describe('a nudge undone after a peer locked the clip', () => {
        const nudgeBatch: AppAction[] = [{ type: 'nudgeClip', payload: { clipId: 'clip-1', beats: 2 } }];

        it('reports the refusal on undo instead of doing nothing silently', async () => {
            registerHandlers();
            seedClip({ startBeat: 0, endBeat: 8 });
            await executeAppActionBatch(nudgeBatch, { source: 'prompt', requireCompensation: true });
            lockClip('clip-1', true);
            const diverged = structuredClone(currentClip());
            const notificationsBefore = notifications.length;

            await undo();

            expect(currentClip()).toEqual(diverged);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot undo') }),
            ]);
        });

        it('reports the refusal on redo after a peer locked the clip while undone', async () => {
            registerHandlers();
            seedClip({ startBeat: 0, endBeat: 8 });
            await executeAppActionBatch(nudgeBatch, { source: 'prompt', requireCompensation: true });
            await undo();
            lockClip('clip-1', true);
            const notificationsBefore = notifications.length;

            await redo();

            expect(currentClip().startBeat).toBe(0);
            expect(undoStore.value?.future).toHaveLength(1);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot redo') }),
            ]);
        });

        it('keeps a fresh nudge of a locked clip a silent no-op', async () => {
            registerHandlers();
            seedClip({ startBeat: 0, endBeat: 8, locked: true });
            const prior = structuredClone(currentClip());

            await executeAppAction(
                { type: 'nudgeClip', payload: { clipId: 'clip-1', beats: 2 } },
                { source: 'prompt' }
            );

            expect(currentClip()).toEqual(prior);
            expect(notifications).toEqual([]);
        });
    });

    describe('a nudge restores its start bit-for-bit', () => {
        it.each([
            { start: 0.0371, beats: 0.25 },
            { start: 0.1, beats: 0.2 },
            { start: 3.3, beats: -1.1 },
            { start: 1 / 3, beats: 0.7 },
            { start: 2.675, beats: 0.005 },
            { start: 0.0371, beats: -0.5 },
        ])(
            'nudge $beats from $start: undo and redo never conflict and every step is exact',
            async ({ start, beats }) => {
                registerHandlers();
                const duration = 4.1;
                seedClip({
                    startBeat: start,
                    endBeat: start + duration,
                    loopOriginBeat: start - 0.0123,
                    audioLoopPassOriginBeat: start + 0.0456,
                });
                const prior = structuredClone(currentClip());

                const result = await executeAppActionBatch(
                    [{ type: 'nudgeClip', payload: { clipId: 'clip-1', beats } }],
                    {
                        source: 'prompt',
                        requireCompensation: true,
                    }
                );
                expect(result.status).toBe('committed');
                const nudged = structuredClone(currentClip());

                for (let round = 0; round < 3; round += 1) {
                    await undo();
                    expect(currentClip()).toEqual(prior);
                    await redo();
                    expect(currentClip()).toEqual(nudged);
                }
                expect(notifications).toEqual([]);
            }
        );
    });

    describe('a nudge guards the whole placement its undo and redo expect', () => {
        const seed: Partial<Clip> = {
            startBeat: 4,
            endBeat: 8,
            loopOriginBeat: 3.5,
            audioLoopPassOriginBeat: 4.25,
        };
        const nudgeBatch: AppAction[] = [{ type: 'nudgeClip', payload: { clipId: 'clip-1', beats: 2 } }];
        const peerEdits: { name: string; edit: () => void }[] = [
            { name: 'a trim of the end', edit: () => trimClipEnd('clip-1', 12) },
            {
                name: 'a loop origin change alone',
                edit: () => updateClip('clip-1', (clip) => ({ ...clip, loopOriginBeat: 1 })),
            },
            {
                name: 'an audio loop pass origin change alone',
                edit: () => updateClip('clip-1', (clip) => ({ ...clip, audioLoopPassOriginBeat: 1 })),
            },
        ];

        it.each(peerEdits)('refuses the undo and keeps $name by a peer', async ({ edit }) => {
            registerHandlers();
            seedClip(seed);
            await executeAppActionBatch(nudgeBatch, { source: 'prompt', requireCompensation: true });
            edit();
            const diverged = structuredClone(currentClip());
            const notificationsBefore = notifications.length;

            await undo();

            expect(currentClip()).toEqual(diverged);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot undo') }),
            ]);
        });

        it.each(peerEdits)('refuses the redo and keeps $name made while undone', async ({ edit }) => {
            registerHandlers();
            seedClip(seed);
            await executeAppActionBatch(nudgeBatch, { source: 'prompt', requireCompensation: true });
            await undo();
            edit();
            const diverged = structuredClone(currentClip());
            const notificationsBefore = notifications.length;

            await redo();

            expect(currentClip()).toEqual(diverged);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(1);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot redo') }),
            ]);
        });

        it('undoes and redoes cleanly when a clip with no anchors is untouched by peers', async () => {
            registerHandlers();
            seedClip({ startBeat: 4, endBeat: 8 });
            const prior = structuredClone(currentClip());

            await executeAppActionBatch(nudgeBatch, { source: 'prompt', requireCompensation: true });
            const nudged = structuredClone(currentClip());
            await undo();
            expect(currentClip()).toEqual(prior);
            await redo();

            expect(currentClip()).toEqual(nudged);
            expect(notifications).toEqual([]);
        });

        it('refuses the undo when a peer adds an anchor the nudged clip did not carry', async () => {
            registerHandlers();
            seedClip({ startBeat: 4, endBeat: 8 });
            await executeAppActionBatch(nudgeBatch, { source: 'prompt', requireCompensation: true });
            updateClip('clip-1', (clip) => ({ ...clip, loopOriginBeat: 5 }));
            const diverged = structuredClone(currentClip());

            await undo();

            expect(currentClip()).toEqual(diverged);
            expect(undoStore.value?.past).toHaveLength(1);
        });
    });

    describe('a fresh nudge refuses a placement it did not record', () => {
        const placementOnly = (placement: { startBeat: number; endBeat: number }): AppAction => ({
            type: 'nudgeClip',
            payload: { clipId: 'clip-1', beats: 0, placement },
        });
        const wholeClip = { startBeat: 0, endBeat: 8 };

        it.each([
            { name: 'a placement before beat 0', action: placementOnly({ startBeat: -4, endBeat: -2 }) },
            { name: 'an inverted placement', action: placementOnly({ startBeat: 8, endBeat: 2 }) },
            { name: 'an empty placement', action: placementOnly({ startBeat: 2, endBeat: 2 }) },
            { name: 'a non-finite placement', action: placementOnly({ startBeat: 0, endBeat: Number.NaN }) },
            {
                name: 'a valid placement without the expectation a recording carries',
                action: placementOnly({ startBeat: 1, endBeat: 3 }),
            },
            {
                name: 'an invalid placement even with an expectation',
                action: {
                    type: 'nudgeClip',
                    payload: {
                        clipId: 'clip-1',
                        beats: 0,
                        expectedPlacement: wholeClip,
                        placement: { startBeat: -4, endBeat: -2 },
                    },
                } satisfies AppAction,
            },
        ])('leaves the clip where it is for $name', async ({ action }) => {
            registerHandlers();
            seedClip(wholeClip);
            const prior = structuredClone(currentClip());

            await expect(executeAppAction(action, { source: 'prompt' })).rejects.toSatisfy(isAppActionConflictError);

            expect(currentClip()).toEqual(prior);
            expect(undoStore.value?.past).toHaveLength(0);
        });

        it('refuses the same payloads in a batch', async () => {
            registerHandlers();
            seedClip(wholeClip);
            const prior = structuredClone(currentClip());

            const result = await executeAppActionBatch([placementOnly({ startBeat: -4, endBeat: -2 })], {
                source: 'prompt',
            });

            expect(result.status).not.toBe('committed');
            expect(currentClip()).toEqual(prior);
        });
    });

    describe('a clip edited more than once in one batch', () => {
        const midiSeed: Partial<Clip> = {
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
            audioOffsetBeats: 0,
            midiOffsetBeats: 0,
        };
        const nudge = (beats: number): AppAction => ({ type: 'nudgeClip', payload: { clipId: 'clip-1', beats } });
        const trimStart = (newStartBeat: number): AppAction => ({
            type: 'trimClipStart',
            payload: { clipId: 'clip-1', newStartBeat },
        });
        const slip = (offset: number): AppAction => ({
            type: 'slipClipContent',
            payload: { clipId: 'clip-1', clipType: 'midi', offset },
        });

        it.each([
            { name: 'a nudge then a trim of the start', actions: [nudge(2), trimStart(3)], start: 3, offset: 1 },
            { name: 'two trims of the start', actions: [trimStart(2), trimStart(4)], start: 4, offset: 4 },
            { name: 'a trim of the start then a slip', actions: [trimStart(2), slip(1)], start: 2, offset: 1 },
        ])('undoes $name back to the exact prior clip', async ({ actions, start, offset }) => {
            registerHandlers();
            seedClip(midiSeed);
            const prior = structuredClone(currentClip());

            const result = await executeAppActionBatch(actions, {
                source: 'prompt',
                requireCompensation: true,
                groupId: 'clip-sequence',
                groupLabel: 'Edit one clip twice',
            });

            expect(result.status).toBe('committed');
            expect(currentClip()).toMatchObject({ startBeat: start, midiOffsetBeats: offset });

            await undo();

            expect(notifications).toEqual([]);
            expect(currentClip()).toEqual(prior);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(actions.length);

            await redo();

            expect(notifications).toEqual([]);
            expect(currentClip()).toMatchObject({ startBeat: start, midiOffsetBeats: offset });
            expect(undoStore.value?.future).toHaveLength(0);
        });

        it('plans a nudge of a locked clip as no movement for the guard that follows it in the batch', async () => {
            registerHandlers();
            seedClip({ startBeat: 4, endBeat: 8, locked: true });
            const prior = structuredClone(currentClip());
            const handler = getArrangementHandlers().nudgeClip;
            const context = { actions: [nudge(2), nudge(1)], actionIndex: 1 };
            const realPlacement = { startBeat: 4, endBeat: 8 };

            const description = handler.describe(
                { type: 'nudgeClip', payload: { clipId: 'clip-1', beats: 1 } },
                context
            );

            // The first nudge leaves the locked clip where it is, so the second plans against the real start.
            expect(description.inverseAction).toEqual({
                type: 'nudgeClip',
                payload: {
                    clipId: 'clip-1',
                    beats: 0,
                    expectedPlacement: realPlacement,
                    placement: realPlacement,
                    automationLanes: [],
                    expectedAutomationLanes: [],
                },
            });
            expect(description.redoAction).toEqual({
                type: 'nudgeClip',
                payload: {
                    clipId: 'clip-1',
                    beats: 1,
                    expectedPlacement: realPlacement,
                    placement: realPlacement,
                    automationLanes: [],
                    expectedAutomationLanes: [],
                },
            });
            const movesNothing: AppAction = {
                type: 'nudgeClip',
                payload: { clipId: 'clip-1', beats: 0, expectedPlacement: realPlacement },
            };
            expect(handler.validate?.(movesNothing, context)).toBe(true);
            // A recorded leg that moves a locked clip cannot replay, so it is refused instead of doing nothing.
            const moves: AppAction = {
                type: 'nudgeClip',
                payload: { clipId: 'clip-1', beats: 1, expectedPlacement: realPlacement },
            };
            expect(handler.validate?.(moves, context)).toBe(false);

            const result = await executeAppActionBatch([nudge(2), nudge(1)], {
                source: 'prompt',
                requireCompensation: true,
            });

            expect(result.status).toBe('conflicted');
            expect(currentClip()).toEqual(prior);
            expect(undoStore.value?.past).toHaveLength(0);
        });

        // The plan does not carry the audio trim's captured state, so the nudge records no inverse.
        it('rejects a guarded edit planned after an audio trim of the same clip', async () => {
            registerHandlers();
            seedClip({ startBeat: 0, endBeat: 8 });
            const prior = structuredClone(currentClip());

            const alone = await executeAppActionBatch([trimStart(2)], { source: 'prompt', requireCompensation: true });
            expect(alone.status).toBe('committed');
            await undo();
            expect(currentClip()).toEqual(prior);

            const result = await executeAppActionBatch([trimStart(2), nudge(1)], {
                source: 'prompt',
                requireCompensation: true,
            });

            expect(result).toMatchObject({
                status: 'rejected',
                reason: 'Action is not compensable inside an atomic batch: nudgeClip',
            });
            expect(currentClip()).toEqual(prior);
        });

        const audioSlip: AppAction = {
            type: 'slipClipContent',
            payload: { clipId: 'clip-1', clipType: 'audio', offset: 1 },
        };
        const renameToHook: AppAction = { type: 'renameClip', payload: { clipId: 'clip-1', name: 'Hook' } };

        // Their undo restores a captured clip through a restore that replays only alone, so they are admitted only alone.
        it.each([
            { name: 'an audio trim of the start after a nudge', actions: [nudge(1), trimStart(2)] },
            { name: 'an audio slip after a nudge', actions: [nudge(1), audioSlip] },
            { name: 'an audio trim of the start after a rename', actions: [renameToHook, trimStart(2)] },
            { name: 'an audio slip after a rename', actions: [renameToHook, audioSlip] },
        ])('refuses $name of the same audio clip, and admits each alone', async ({ actions }) => {
            registerHandlers();
            seedClip({ startBeat: 0, endBeat: 8, name: 'A' });
            const prior = structuredClone(currentClip());

            const alone = await executeAppActionBatch(actions.slice(-1), {
                source: 'prompt',
                requireCompensation: true,
            });
            expect(alone.status).toBe('committed');
            await undo();
            expect(currentClip()).toEqual(prior);

            const result = await executeAppActionBatch(actions, { source: 'prompt', requireCompensation: true });

            expect({
                refused: result.status === 'rejected' || result.status === 'conflicted',
                clip: currentClip(),
                entries: undoStore.value?.past.length,
            }).toEqual({ refused: true, clip: prior, entries: 0 });
        });

        it('plans a guarded edit after an earlier action split the clip and undoes both as one', async () => {
            registerHandlers();
            seedClip({ type: 'midi', startBeat: 0, endBeat: 8, audioOffsetBeats: 0, midiOffsetBeats: 0 });
            const priorTracks = structuredClone(trackStore.value?.tracks);

            const result = await executeAppActionBatch(
                [
                    { type: 'splitClip', payload: { clipId: 'clip-1', beat: 4 } },
                    { type: 'trimClipEnd', payload: { clipId: 'clip-1', newEndBeat: 3 } },
                ],
                { source: 'prompt', requireCompensation: true, groupId: 'split-then-trim' }
            );

            expect(result.status).toBe('committed');
            expect(currentClip()).toMatchObject({ startBeat: 0, endBeat: 3 });

            await undo();

            expect(notifications).toEqual([]);
            expect(trackStore.value?.tracks).toEqual(priorTracks);
        });
    });
    describe.each([
        {
            name: 'muteClip',
            seed: { muted: false },
            action: { type: 'muteClip', payload: { clipId: 'clip-1', muted: true } } satisfies AppAction,
            peerRevert: () => muteClip('clip-1', false),
            prior: (clip: Clip) => clip.muted,
            before: false,
        },
        {
            name: 'lockClip',
            seed: { locked: false },
            action: { type: 'lockClip', payload: { clipId: 'clip-1', locked: true } } satisfies AppAction,
            peerRevert: () => lockClip('clip-1', false),
            prior: (clip: Clip) => clip.locked,
            before: false,
        },
        {
            name: 'renameClip',
            seed: {},
            action: { type: 'renameClip', payload: { clipId: 'clip-1', name: 'Renamed' } } satisfies AppAction,
            peerRevert: () => renameClip('clip-1', 'Second'),
            prior: (clip: Clip) => clip.name,
            before: 'Second',
        },
    ])('$name after a peer already restored the value', ({ seed, action, peerRevert, prior, before }) => {
        it('consumes the entry on undo so the earlier edit is reachable', async () => {
            registerHandlers();
            seedClip({ name: 'First', ...seed });
            await executeAppAction(
                { type: 'renameClip', payload: { clipId: 'clip-1', name: 'Second' } },
                { source: 'prompt' }
            );
            await executeAppAction(action, { source: 'prompt' });
            peerRevert();
            expect(prior(currentClip())).toEqual(before);

            await undo();

            expect(notifications).toEqual([]);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(1);

            await undo();

            expect(currentClip().name).toBe('First');
            expect(undoStore.value?.past).toHaveLength(0);
        });
    });
});
