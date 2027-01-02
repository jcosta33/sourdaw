import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    clipSelectionStore,
    defaultClipSelectionState,
    takeLaneStore,
    trackStore,
    type Clip,
    type Track,
} from '#/modules/Arrangement/stores';
import {
    getArrangementHandlers,
    readUndoEntriesAudioBufferIds,
    setTimeOperationDependencies,
} from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import {
    getAutomationHandlers,
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, undoHistoryStore } from '#/modules/Command/stores';
import {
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
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import {
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getMidiNoteTransformHandlers,
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { defaultTransportState, playheadPositionRef, tempoMapStore, transportStore } from '#/modules/Transport/stores';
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

import { shortcutStore } from '../../../../stores/shortcutStore';
import { handleKeydown, type KeyDescriptor } from '../handleKeydown';

const actionHarness = vi.hoisted(() => ({
    opens: [] as Promise<void>[],
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeUserAppAction: (...args: Parameters<typeof actual.executeUserAppAction>) => {
            const opening = actual.executeUserAppAction(...args);
            actionHarness.opens.push(opening);
            return opening;
        },
    };
});

type NotificationEvents = { 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload };

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function createTrack(id: string, name: string, clips: Clip[], overrides?: Partial<Track>): Track {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#3b82f6',
        clips,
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
        ...overrides,
    };
}

function createClip(id: string, trackId: string, startBeat: number, endBeat: number, overrides?: Partial<Clip>): Clip {
    return {
        id,
        trackId,
        name: id,
        startBeat,
        endBeat,
        type: 'audio',
        audioBufferId: 'buf-default',
        audioOffsetBeats: 0,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function keyDescriptor(overrides: Partial<KeyDescriptor> & { key: string }): KeyDescriptor {
    return { mod: false, shift: false, alt: false, repeat: false, keyTarget: 'workspace', ...overrides };
}

const INSERT_SILENCE_KEY = keyDescriptor({ key: 'i', mod: true, shift: true });
const DUPLICATE_TIME_RANGE_KEY = keyDescriptor({ key: 'r', mod: true, shift: true });
const DUPLICATE_WITH_MARQUEE_KEY = keyDescriptor({ key: 'd', mod: true });
const DELETE_TIME_RANGE_KEY = keyDescriptor({ key: 'Backspace', mod: true });

function undoDepth(): number {
    return undoHistoryStore.value?.past.length ?? 0;
}

function readClip(clipId: string): Clip | undefined {
    return trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId);
}

function readTracks(): Track[] {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        throw new Error('Expected trackStore to be initialized');
    }
    return tracks;
}

async function pressShortcutAndAwait(desc: KeyDescriptor): Promise<void> {
    const index = actionHarness.opens.length;
    const handled = handleKeydown(desc);
    expect(handled).toBe(true);
    const opening = actionHarness.opens[index];
    if (!opening) {
        throw new Error(`Expected shortcut "${desc.key}" to dispatch through executeUserAppAction`);
    }
    await opening;
    flushAutomergeStorageWrites();
}

describe('time-range keyboard shortcut write protection and dispatch integration', () => {
    let stopProjectionBridge: () => void = () => undefined;
    let notifications: NotifyPayload[] = [];
    let unsubscribeNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        fillActionDispatchRegisteredPorts();
        actionHarness.opens.length = 0;
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('time shortcut protection integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        sessionStorage.removeItem('sourdaw-undo-session');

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

        setCommandEventBus({ emit: async () => undefined });
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeNotifications = notificationEventBus.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        setNotificationEventBus(notificationEventBus);

        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);

        const currentShortcuts = shortcutStore.value;
        if (currentShortcuts) {
            shortcutStore.set({ definitions: currentShortcuts.definitions, customMappings: {} });
        }

        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        tempoMapStore.set({ changes: [] });
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        playheadPositionRef.current = 0;
        clipSelectionStore.set(defaultClipSelectionState);
    });

    afterEach(() => {
        unsubscribeNotifications();
        unsubscribeNotifications = () => undefined;
        stopProjectionBridge();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        clipSelectionStore.set(defaultClipSelectionState);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        tempoMapStore.set({ changes: [] });
        transportStore.set(structuredClone(defaultTransportState));
        playheadPositionRef.current = 0;
        sessionStorage.removeItem('sourdaw-undo-session');
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        Container.clear();
    });

    it('refuses mod+shift+i (Insert Silence) when a locked clip lies after the marquee selection', async () => {
        const lockedClip = createClip('locked-after', 'track-1', 16, 20, { name: 'Locked After', locked: true });
        trackStore.set({
            tracks: [createTrack('track-1', 'Audio 1', [lockedClip])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            marqueeSelection: { startBeat: 4, endBeat: 8, trackIds: ['track-1'] },
        });
        flushAutomergeStorageWrites();
        const beforeTracks = structuredClone(readTracks());

        await pressShortcutAndAwait(INSERT_SILENCE_KEY);

        expect(trackStore.value?.tracks).toEqual(beforeTracks);
        expect(readClip('locked-after')).toMatchObject({ startBeat: 16, endBeat: 20 });
        expect(undoDepth()).toBe(0);
        expect(notifications).toHaveLength(1);
        expect(notifications[0]?.level).toBe('warning');
        expect(notifications[0]?.message).toContain('Clip "Locked After" on track "Audio 1" is locked');
    });

    it('refuses mod+shift+i (Insert Silence) when a locked clip starts before and straddles the marquee selection', async () => {
        const straddlingClip = createClip('locked-straddle', 'track-1', 0, 12, {
            name: 'Locked Straddle',
            locked: true,
        });
        trackStore.set({
            tracks: [createTrack('track-1', 'Audio 1', [straddlingClip])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            marqueeSelection: { startBeat: 4, endBeat: 8, trackIds: ['track-1'] },
        });
        flushAutomergeStorageWrites();
        const beforeTracks = structuredClone(readTracks());

        await pressShortcutAndAwait(INSERT_SILENCE_KEY);

        expect(trackStore.value?.tracks).toEqual(beforeTracks);
        expect(trackStore.value?.tracks[0]?.clips).toHaveLength(1);
        expect(readClip('locked-straddle')).toMatchObject({ startBeat: 0, endBeat: 12 });
        expect(undoDepth()).toBe(0);
        expect(notifications).toHaveLength(1);
        expect(notifications[0]?.level).toBe('warning');
        expect(notifications[0]?.message).toContain('Clip "Locked Straddle" on track "Audio 1" is locked');
    });

    it('refuses mod+shift+i (Insert Silence) when a frozen track holds a clip ending after startBeat', async () => {
        const frozenClip = createClip('frozen-clip', 'track-frozen', 6, 10, { name: 'Frozen Clip' });
        trackStore.set({
            tracks: [
                createTrack('track-open', 'Open Track', []),
                createTrack('track-frozen', 'Frozen Strings', [frozenClip], {
                    frozen: true,
                    freezeState: { status: 'frozen' },
                }),
            ],
            selectedTrackId: 'track-open',
            ghostClips: [],
        });
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            marqueeSelection: { startBeat: 4, endBeat: 8, trackIds: ['track-open'] },
        });
        flushAutomergeStorageWrites();
        const beforeTracks = structuredClone(readTracks());

        await pressShortcutAndAwait(INSERT_SILENCE_KEY);

        expect(trackStore.value?.tracks).toEqual(beforeTracks);
        expect(undoDepth()).toBe(0);
        expect(notifications).toHaveLength(1);
        expect(notifications[0]?.level).toBe('warning');
        expect(notifications[0]?.message).toContain('Track "Frozen Strings" is frozen');
    });

    it.each([
        {
            shortcutName: 'mod+shift+r (Duplicate Time Range)',
            desc: DUPLICATE_TIME_RANGE_KEY,
            caseName: 'a locked clip after the marquee',
            buildTracks: () => [
                createTrack('track-1', 'Audio 1', [
                    createClip('unlocked-inside', 'track-1', 4, 8),
                    createClip('locked-after', 'track-1', 16, 20, { name: 'Locked After', locked: true }),
                ]),
            ],
            expectedFragment: 'Clip "Locked After" on track "Audio 1" is locked',
        },
        {
            shortcutName: 'mod+shift+r (Duplicate Time Range)',
            desc: DUPLICATE_TIME_RANGE_KEY,
            caseName: 'a locked clip straddling the marquee start',
            buildTracks: () => [
                createTrack('track-1', 'Audio 1', [
                    createClip('locked-straddle', 'track-1', 0, 12, { name: 'Locked Straddle', locked: true }),
                ]),
            ],
            expectedFragment: 'Clip "Locked Straddle" on track "Audio 1" is locked',
        },
        {
            shortcutName: 'mod+shift+r (Duplicate Time Range)',
            desc: DUPLICATE_TIME_RANGE_KEY,
            caseName: 'a clip on a frozen track',
            buildTracks: () => [
                createTrack('track-open', 'Open Track', [createClip('unlocked-inside', 'track-open', 4, 8)]),
                createTrack('track-frozen', 'Frozen Drums', [createClip('frozen-clip', 'track-frozen', 6, 10)], {
                    frozen: true,
                    freezeState: { status: 'frozen' },
                }),
            ],
            expectedFragment: 'Track "Frozen Drums" is frozen',
        },
        {
            shortcutName: 'mod+d (Duplicate with marquee)',
            desc: DUPLICATE_WITH_MARQUEE_KEY,
            caseName: 'a locked clip after the marquee',
            buildTracks: () => [
                createTrack('track-1', 'Audio 1', [
                    createClip('unlocked-inside', 'track-1', 4, 8),
                    createClip('locked-after', 'track-1', 16, 20, { name: 'Locked After', locked: true }),
                ]),
            ],
            expectedFragment: 'Clip "Locked After" on track "Audio 1" is locked',
        },
        {
            shortcutName: 'mod+d (Duplicate with marquee)',
            desc: DUPLICATE_WITH_MARQUEE_KEY,
            caseName: 'a locked clip straddling the marquee start',
            buildTracks: () => [
                createTrack('track-1', 'Audio 1', [
                    createClip('locked-straddle', 'track-1', 0, 12, { name: 'Locked Straddle', locked: true }),
                ]),
            ],
            expectedFragment: 'Clip "Locked Straddle" on track "Audio 1" is locked',
        },
        {
            shortcutName: 'mod+d (Duplicate with marquee)',
            desc: DUPLICATE_WITH_MARQUEE_KEY,
            caseName: 'a clip on a frozen track',
            buildTracks: () => [
                createTrack('track-open', 'Open Track', [createClip('unlocked-inside', 'track-open', 4, 8)]),
                createTrack('track-frozen', 'Frozen Drums', [createClip('frozen-clip', 'track-frozen', 6, 10)], {
                    frozen: true,
                    freezeState: { status: 'frozen' },
                }),
            ],
            expectedFragment: 'Track "Frozen Drums" is frozen',
        },
    ])(
        'refuses $shortcutName when protected by $caseName, moving or splitting nothing',
        async ({ desc, buildTracks, expectedFragment }) => {
            const tracks = buildTracks();
            const firstTrack = tracks[0];
            if (!firstTrack) {
                throw new Error('Expected at least one track');
            }
            trackStore.set({
                tracks,
                selectedTrackId: firstTrack.id,
                ghostClips: [],
            });
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                marqueeSelection: { startBeat: 4, endBeat: 8, trackIds: [firstTrack.id] },
            });
            flushAutomergeStorageWrites();
            const beforeTracks = structuredClone(readTracks());

            await pressShortcutAndAwait(desc);

            expect(trackStore.value?.tracks).toEqual(beforeTracks);
            expect(undoDepth()).toBe(0);
            expect(notifications).toHaveLength(1);
            expect(notifications[0]?.level).toBe('warning');
            expect(notifications[0]?.message).toContain(expectedFragment);
        }
    );

    describe('mod+Backspace (Delete Time Range) trackIds scoping', () => {
        it.each([
            {
                label: 'a locked clip overlapping and straddling startBeat on a selected track',
                buildTracks: () => [
                    createTrack('track-selected', 'Selected Audio', [
                        createClip('locked-straddle', 'track-selected', 2, 6, {
                            name: 'Locked Overlap',
                            locked: true,
                        }),
                    ]),
                ],
                expectedFragment: 'Clip "Locked Overlap" on track "Selected Audio" is locked',
            },
            {
                label: 'a frozen selected track',
                buildTracks: () => [
                    createTrack('track-selected', 'Frozen Selected', [createClip('c1', 'track-selected', 2, 6)], {
                        frozen: true,
                        freezeState: { status: 'frozen' },
                    }),
                ],
                expectedFragment: 'Track "Frozen Selected" is frozen',
            },
        ])('refuses mod+Backspace when marquee targets $label', async ({ buildTracks, expectedFragment }) => {
            trackStore.set({
                tracks: buildTracks(),
                selectedTrackId: 'track-selected',
                ghostClips: [],
            });
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                marqueeSelection: { startBeat: 4, endBeat: 8, trackIds: ['track-selected'] },
            });
            flushAutomergeStorageWrites();
            const beforeTracks = structuredClone(readTracks());

            await pressShortcutAndAwait(DELETE_TIME_RANGE_KEY);

            expect(trackStore.value?.tracks).toEqual(beforeTracks);
            expect(undoDepth()).toBe(0);
            expect(notifications).toHaveLength(1);
            expect(notifications[0]?.level).toBe('warning');
            expect(notifications[0]?.message).toContain(expectedFragment);
        });

        it('succeeds on mod+Backspace when a locked clip sits on an unselected track while global mod+shift+i refuses', async () => {
            const openClip = createClip('open-span', 'track-open', 0, 12, { name: 'Open Span' });
            const unselectedLocked = createClip('locked-peer', 'track-locked', 6, 10, {
                name: 'Locked Peer',
                locked: true,
            });
            trackStore.set({
                tracks: [
                    createTrack('track-open', 'Open Track', [openClip]),
                    createTrack('track-locked', 'Locked Peer Track', [unselectedLocked]),
                ],
                selectedTrackId: 'track-open',
                ghostClips: [],
            });
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                marqueeSelection: { startBeat: 4, endBeat: 8, trackIds: ['track-open'] },
            });
            flushAutomergeStorageWrites();
            const beforeTracks = structuredClone(readTracks());

            await pressShortcutAndAwait(INSERT_SILENCE_KEY);

            expect(trackStore.value?.tracks).toEqual(beforeTracks);
            expect(undoDepth()).toBe(0);
            expect(notifications).toHaveLength(1);
            expect(notifications[0]?.level).toBe('warning');
            expect(notifications[0]?.message).toContain('Clip "Locked Peer" on track "Locked Peer Track" is locked');

            notifications = [];
            await pressShortcutAndAwait(DELETE_TIME_RANGE_KEY);

            expect(notifications).toEqual([]);
            expect(undoDepth()).toBe(1);
            expect(trackStore.value?.tracks[0]?.clips.map((clip) => [clip.startBeat, clip.endBeat])).toEqual([
                [0, 4],
                [8, 12],
            ]);
            expect(trackStore.value?.tracks[1]?.clips).toEqual([unselectedLocked]);
        });
    });

    it('records macro, retains audioBufferId in undo history, and restores exact clip on undo/redo for mod+shift+i', async () => {
        const audioClip = createClip('insert-audio', 'track-1', 2, 10, {
            name: 'Insert Audio',
            audioBufferId: 'buf-insert-test',
        });
        trackStore.set({
            tracks: [createTrack('track-1', 'Audio 1', [audioClip])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            marqueeSelection: { startBeat: 4, endBeat: 8, trackIds: ['track-1'] },
        });
        macroStore.set({ macros: [], recording: true, currentRecording: [] });
        flushAutomergeStorageWrites();
        const beforeTracks = structuredClone(readTracks());

        await pressShortcutAndAwait(INSERT_SILENCE_KEY);

        expect(notifications).toEqual([]);
        const afterClips = trackStore.value?.tracks[0]?.clips ?? [];
        expect(afterClips.map((clip) => [clip.startBeat, clip.endBeat])).toEqual([
            [2, 4],
            [8, 14],
        ]);
        expect(afterClips.every((clip) => clip.audioBufferId === 'buf-insert-test')).toBe(true);
        const afterTracks = structuredClone(readTracks());

        expect(macroStore.value?.currentRecording).toEqual([
            { type: 'insertTime', payload: { atBeat: 4, durationBeats: 4 } },
        ]);
        const past = undoHistoryStore.value?.past ?? [];
        expect(past).toHaveLength(1);
        expect(readUndoEntriesAudioBufferIds(past)).toContain('buf-insert-test');

        expect((await undo()).headConsumed).toBe(true);
        flushAutomergeStorageWrites();
        expect(trackStore.value?.tracks).toEqual(beforeTracks);
        expect(readClip('insert-audio')?.audioBufferId).toBe('buf-insert-test');

        await redo();
        flushAutomergeStorageWrites();
        expect(trackStore.value?.tracks).toEqual(afterTracks);
    });

    it('records macro, retains audioBufferId in undo history, and restores exact clip on undo/redo for mod+shift+r', async () => {
        const audioClip = createClip('dup-audio', 'track-1', 4, 8, {
            name: 'Dup Audio',
            audioBufferId: 'buf-dup-test',
        });
        trackStore.set({
            tracks: [createTrack('track-1', 'Audio 1', [audioClip])],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            marqueeSelection: { startBeat: 4, endBeat: 8, trackIds: ['track-1'] },
        });
        macroStore.set({ macros: [], recording: true, currentRecording: [] });
        flushAutomergeStorageWrites();
        const beforeTracks = structuredClone(readTracks());

        await pressShortcutAndAwait(DUPLICATE_TIME_RANGE_KEY);

        expect(notifications).toEqual([]);
        const afterClips = trackStore.value?.tracks[0]?.clips ?? [];
        expect(afterClips).toHaveLength(2);
        expect(afterClips.map((clip) => [clip.startBeat, clip.endBeat])).toEqual([
            [4, 8],
            [8, 12],
        ]);
        expect(afterClips.every((clip) => clip.audioBufferId === 'buf-dup-test')).toBe(true);
        const afterTracks = structuredClone(readTracks());

        expect(macroStore.value?.currentRecording).toEqual([
            expect.objectContaining({
                type: 'duplicateTimeRange',
                payload: expect.objectContaining({ startBeat: 4, endBeat: 8 }),
            }),
        ]);
        const past = undoHistoryStore.value?.past ?? [];
        expect(past).toHaveLength(1);
        expect(readUndoEntriesAudioBufferIds(past)).toContain('buf-dup-test');

        expect((await undo()).headConsumed).toBe(true);
        flushAutomergeStorageWrites();
        expect(trackStore.value?.tracks).toEqual(beforeTracks);
        expect(readClip('dup-audio')?.audioBufferId).toBe('buf-dup-test');

        await redo();
        flushAutomergeStorageWrites();
        expect(trackStore.value?.tracks).toEqual(afterTracks);
    });
});
