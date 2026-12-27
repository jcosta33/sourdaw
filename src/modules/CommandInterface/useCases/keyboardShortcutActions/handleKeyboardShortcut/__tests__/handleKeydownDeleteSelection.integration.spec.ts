import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    addWarpMarker,
    clipSelectionStore,
    defaultClipSelectionState,
    defaultGainEnvelopeStoreState,
    gainEnvelopeStore,
    trackStore,
    warpStates,
    type Clip,
    type Track,
} from '#/modules/Arrangement/stores';
import {
    addGainEnvelopePoint,
    getArrangementHandlers,
    setTimeOperationDependencies,
} from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import {
    getAutomationHandlers,
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    captureUndoHistory,
    clearUndoHistory,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    setCommandEventBus,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getMidiNoteTransformHandlers,
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import {
    getTransportHandlers,
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { handleKeydown, type KeyDescriptor } from '../handleKeydown';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const TRACK_ID = 'track-keys';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function createClipFixture(id: string, startBeat: number, endBeat: number): Clip {
    return {
        id,
        trackId: TRACK_ID,
        name: `Clip ${id}`,
        startBeat,
        endBeat,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
}

function createTrackFixture(clips: readonly Clip[]): Track {
    return {
        id: TRACK_ID,
        name: 'Keys',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [...clips],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function trackClips(): Clip[] {
    return trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.clips ?? [];
}

function deleteKeyDescriptor(key: 'Delete' | 'Backspace' = 'Delete'): KeyDescriptor {
    return { key, mod: false, shift: false, alt: false, repeat: false, keyTarget: 'workspace' };
}

function protectSelectedClips(kind: 'locked' | 'frozen'): void {
    const state = trackStore.value;
    if (!state) {
        throw new Error('Missing track state fixture');
    }
    trackStore.set({
        ...state,
        tracks: state.tracks.map((track) => {
            if (track.id !== TRACK_ID) {
                return track;
            }
            return {
                ...track,
                frozen: track.frozen || kind === 'frozen',
                clips: track.clips.map((clip) => ({
                    ...clip,
                    locked: clip.locked || (kind === 'locked' && clip.id === 'clip-a'),
                })),
            };
        }),
    });
    flushAutomergeStorageWrites();
}

/**
 * Issue #3627 end to end: the Delete key travels the whole chain a user's
 * keypress does — the real shortcut store's shipped `editing.deleteSelection`
 * binding resolves the key, `deleteSelectionShortcut` dispatches one batch
 * of registered `removeClip` actions under one fresh undo group, the
 * real arrangement handlers retire the clips with their MIDI data and
 * satellites, and a single real `undo()` replays the grouped inverses so both
 * clips return with their notes, pitch bend, gain envelope, warp marker, and
 * ripple geometry. Nothing here is mocked: the `deleteClips` seam the unit
 * specs pin with a mock is the real use case and kernel here.
 *
 * Lives in CommandInterface because `handleKeydown` is internal to this module
 * (no barrel exports it), and test files may not deep-import foreign module
 * paths — the arrangement-side integration specs cannot reach it.
 */
describe('handleKeydown deleteSelection integration (issue #3627)', () => {
    let notifications: NotifyPayload[] = [];
    let unsubscribeFromNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        // The delete path never emits on the command bus; this only satisfies
        // the DI token so the real handleKeydown resolves a real container.
        setCommandEventBus({ emit: async () => undefined });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('keyboard delete selection integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });

        trackStore.set({
            tracks: [createTrackFixture([createClipFixture('clip-a', 0, 4), createClipFixture('clip-b', 4, 8)])],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-a': [{ id: 'note-a-1', pitch: 60, startBeat: 0, duration: 2, velocity: 100 }],
                'clip-b': [{ id: 'note-b-1', pitch: 64, startBeat: 0.5, duration: 1, velocity: 88 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-b': [{ id: 'pb-b-1', value: 2000, beat: 1, channel: 0 }],
            },
        });
        addGainEnvelopePoint('clip-a', 1, -3);
        addWarpMarker('clip-b', 1, 1.5);
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            selectedClipId: 'clip-a',
            selectedClipIds: ['clip-a', 'clip-b'],
        });
        // Direct fixture writes have no action owner; settle them before the keypress.
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        clipSelectionStore.set(defaultClipSelectionState);
        gainEnvelopeStore.set(defaultGainEnvelopeStoreState);
        warpStates.clear();
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        unsubscribeFromNotifications();
        unsubscribeFromNotifications = () => undefined;
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('deletes two selected clips from one Delete keypress as one undo group, and one undo restores both clips with their MIDI data, satellites, and geometry', async () => {
        const prevent = handleKeydown(deleteKeyDescriptor());
        expect(prevent).toBe(true);

        // `handleKeydown` returns while the shortcut settles its batch, so the
        // real kernel's completion is observed through
        // the state it owns: both clips gone and both history entries landed.
        await vi.waitFor(() => {
            expect(trackClips()).toEqual([]);
            expect(undoStore.value?.past).toHaveLength(2);
        });

        // One keypress, one undo group: both history entries share the
        // gesture's fresh `delete-clips-*` group id. The barrel's
        // `undoStore` read model freezes entries down to their label, so the
        // id is read through the history-capture use case instead.
        const capturedPast = captureUndoHistory().past;
        expect(capturedPast[0]?.groupId).toMatch(/^delete-clips-/u);
        expect(capturedPast[1]?.groupId).toBe(capturedPast[0]?.groupId);
        expect(clipSelectionStore.value?.selectedClipIds).toEqual([]);
        expect(clipSelectionStore.value?.selectedClipId).toBeNull();

        // The clips' MIDI data and satellites retired with them, so the undo
        // assertions below cannot pass vacuously.
        expect(midiStore.value?.notesByClipId['clip-a']).toBeUndefined();
        expect(midiStore.value?.notesByClipId['clip-b']).toBeUndefined();
        expect(midiStore.value?.pitchBendByClipId['clip-b']).toBeUndefined();
        expect(gainEnvelopeStore.value?.envelopes['clip-a']).toBeUndefined();
        expect(warpStates.has('clip-b')).toBe(false);

        await undo();

        expect(notifications).toEqual([]);
        expect(
            trackClips()
                .map((clip) => clip.id)
                .sort()
        ).toEqual(['clip-a', 'clip-b']);
        // The ripple-aware inverse un-shifts clip-b back to its original span.
        // Store order after a grouped restore is an internal detail, so the
        // geometries are compared id-sorted rather than in array order.
        expect(
            trackClips()
                .map((clip) => ({ id: clip.id, startBeat: clip.startBeat, endBeat: clip.endBeat }))
                .sort((alpha, beta) => alpha.id.localeCompare(beta.id))
        ).toEqual([
            { id: 'clip-a', startBeat: 0, endBeat: 4 },
            { id: 'clip-b', startBeat: 4, endBeat: 8 },
        ]);

        expect(midiStore.value?.notesByClipId['clip-a']).toEqual([
            { id: 'note-a-1', pitch: 60, startBeat: 0, duration: 2, velocity: 100 },
        ]);
        expect(midiStore.value?.notesByClipId['clip-b']).toEqual([
            { id: 'note-b-1', pitch: 64, startBeat: 0.5, duration: 1, velocity: 88 },
        ]);
        expect(midiStore.value?.pitchBendByClipId['clip-b']).toEqual([
            { id: 'pb-b-1', value: 2000, beat: 1, channel: 0 },
        ]);

        const restoredEnvelope = gainEnvelopeStore.value?.envelopes['clip-a'];
        expect(restoredEnvelope?.enabled).toBe(true);
        expect(
            restoredEnvelope?.points.map((point) => ({ beatOffset: point.beatOffset, gainDb: point.gainDb }))
        ).toEqual([
            { beatOffset: 0, gainDb: 0 },
            { beatOffset: 1, gainDb: -3 },
        ]);
        expect(warpStates.get('clip-b')?.markers).toEqual([
            expect.objectContaining({ originalBeat: 1, warpedBeat: 1.5 }),
        ]);

        // The whole gesture was one undo step: nothing left to undo, and both
        // inverses sit on the redo stack together.
        expect(undoStore.value?.past).toEqual([]);
        expect(undoStore.value?.future).toHaveLength(2);
    });

    it('persists marquee Delete Time Range across CRDT save/load and rehydration without touching unselected peer tracks', async () => {
        const stopProjectionBridge = setupProjectionBridge();
        const hydrateProductionContracts = () => {
            clearHandlerRegistry();
            registerProductionCommandHandlers([
                getArrangementHandlers(),
                getAudioRenderingHandlers(),
                getAutomationHandlers(),
                getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
                getChordTrackHandlers(),
                getMidiNoteTransformHandlers(),
                getMidiGrooveHandlers(),
                getProjectHandlers(),
                getTransportHandlers(),
                getYeastHandlers(),
            ]);
        };
        try {
            registerProjectSlotProjections();
            sessionStorage.removeItem('sourdaw-undo-session');
            hydrateProductionContracts();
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

            const peerTrack: Track = {
                ...createTrackFixture([
                    {
                        ...createClipFixture('peer-clip', 2, 6),
                        trackId: 'track-peer',
                    },
                ]),
                id: 'track-peer',
                name: 'Peer',
            };
            trackStore.set({
                tracks: [createTrackFixture([createClipFixture('clip-span', 0, 8)]), peerTrack],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: {
                    'clip-span': [
                        { id: 'n-keep-left', pitch: 60, startBeat: 0.5, duration: 1, velocity: 100 },
                        { id: 'n-cut', pitch: 62, startBeat: 3, duration: 1, velocity: 100 },
                        { id: 'n-keep-right', pitch: 64, startBeat: 6.5, duration: 1, velocity: 100 },
                    ],
                    'peer-clip': [{ id: 'peer-note', pitch: 67, startBeat: 1, duration: 1, velocity: 90 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                marqueeSelection: { startBeat: 2, endBeat: 6, trackIds: [TRACK_ID] },
            });
            flushAutomergeStorageWrites();

            const originalTracks = structuredClone(trackStore.value!.tracks);
            const originalMidi = structuredClone(midiStore.value);
            const originalDoc = structuredClone(getCrdtDoc('root'));

            const prevent = handleKeydown(deleteKeyDescriptor());
            expect(prevent).toBe(true);

            await vi.waitFor(() => {
                const raw = sessionStorage.getItem('sourdaw-undo-session');
                const parsed: unknown = raw ? JSON.parse(raw) : null;
                const past = typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'past') : undefined;
                expect(Array.isArray(past) ? past : []).toHaveLength(1);
            });
            flushAutomergeStorageWrites();

            // Selected track was excised [2, 6); unselected peer track and its MIDI were untouched.
            expect(trackClips().map((clip) => [clip.startBeat, clip.endBeat])).toEqual([
                [0, 2],
                [6, 8],
            ]);
            expect(trackStore.value?.tracks.find((t) => t.id === 'track-peer')?.clips).toEqual(peerTrack.clips);
            expect(midiStore.value?.notesByClipId['peer-clip']).toEqual(originalMidi?.notesByClipId['peer-clip']);
            expect(clipSelectionStore.value?.marqueeSelection).toBeNull();

            const deletedTracks = structuredClone(trackStore.value!.tracks);
            const deletedMidi = structuredClone(midiStore.value);
            const deletedDoc = structuredClone(getCrdtDoc('root'));

            const reload = () => {
                flushAutomergeStorageWrites();
                const doc = getCrdtDoc('root');
                if (!doc) {
                    throw new Error('Expected root CRDT document');
                }
                replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load(Automerge.save(doc)) });
                projectCrdtToStores({ resetProjections: true });
                hydrateProductionContracts();
            };

            reload();
            expect(undoStore.value?.past).toHaveLength(1);
            expect((await undo()).headConsumed).toBe(true);
            flushAutomergeStorageWrites();
            expect(trackStore.value?.tracks).toEqual(originalTracks);
            expect(midiStore.value).toEqual(originalMidi);
            expect(getCrdtDoc('root')).toEqual(originalDoc);

            await vi.waitFor(() => expect(undoStore.value?.future).toHaveLength(1));
            reload();
            expect(undoStore.value?.future).toHaveLength(1);
            await redo();
            flushAutomergeStorageWrites();
            expect(trackStore.value?.tracks).toEqual(deletedTracks);
            expect(midiStore.value).toEqual(deletedMidi);
            expect(getCrdtDoc('root')).toEqual(deletedDoc);
        } finally {
            stopProjectionBridge();
            sessionStorage.removeItem('sourdaw-undo-session');
        }
    });

    it.each([
        {
            name: 'locked overlapping clip on the selected track',
            track: () =>
                createTrackFixture([
                    {
                        ...createClipFixture('locked-clip', 1, 7),
                        locked: true,
                    },
                ]),
            marquee: { startBeat: 2, endBeat: 6, trackIds: [TRACK_ID] },
        },
        {
            name: 'frozen selected track',
            track: () => ({
                ...createTrackFixture([createClipFixture('frozen-clip', 1, 7)]),
                frozen: true,
                freezeState: { status: 'frozen' as const },
            }),
            marquee: { startBeat: 2, endBeat: 6, trackIds: [TRACK_ID] },
        },
    ])(
        'preserves marqueeSelection, warns the user, and writes no history/CRDT/store state when Delete hits a $name',
        async ({ track, marquee }) => {
            sessionStorage.removeItem('sourdaw-undo-session');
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
            trackStore.set({
                tracks: [track()],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                marqueeSelection: marquee,
            });
            flushAutomergeStorageWrites();

            const beforeTracks = structuredClone(trackStore.value);
            const beforeDoc = structuredClone(getCrdtDoc('root'));

            const prevent = handleKeydown(deleteKeyDescriptor());
            expect(prevent).toBe(true);

            await vi.waitFor(() => {
                expect(notifications).toHaveLength(1);
            });
            flushAutomergeStorageWrites();

            expect(notifications[0]?.level).toBe('warning');
            expect(clipSelectionStore.value?.marqueeSelection).toEqual(marquee);
            expect(trackStore.value).toEqual(beforeTracks);
            expect(getCrdtDoc('root')).toEqual(beforeDoc);
            expect(undoStore.value?.past).toEqual([]);
            expect(sessionStorage.getItem('sourdaw-undo-session')).toBeNull();
        }
    );

    it.each([
        ['Delete', 'locked', ['Clip "Clip clip-a" on track "Keys" is locked']],
        ['Backspace', 'locked', ['Clip "Clip clip-a" on track "Keys" is locked']],
        [
            'Delete',
            'frozen',
            ['Track "Keys" is frozen', 'Clip "Clip clip-a" on track "Keys"', 'Clip "Clip clip-b" on track "Keys"'],
        ],
        [
            'Backspace',
            'frozen',
            ['Track "Keys" is frozen', 'Clip "Clip clip-a" on track "Keys"', 'Clip "Clip clip-b" on track "Keys"'],
        ],
    ] as const)(
        'refuses %s of a selection containing a %s clip as one step and names the protection',
        async (key, kind, fragments) => {
            protectSelectedClips(kind);
            const before = JSON.stringify(trackClips());

            const prevent = handleKeydown(deleteKeyDescriptor(key));
            expect(prevent).toBe(true);

            await vi.waitFor(() => expect(notifications).toHaveLength(1));
            expect(notifications[0]?.level).toBe('warning');
            expect(notifications[0]?.message).toContain('Delete 2 clips was refused:');
            for (const fragment of fragments) {
                expect(notifications[0]?.message).toContain(fragment);
            }
            expect(JSON.stringify(trackClips())).toBe(before);
            expect(undoStore.value?.past).toEqual([]);
        }
    );
});
