import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultTrackState,
    markerStore,
    sanitizeTrackSnapshot,
    trackStore,
    type Track,
} from '#/modules/Arrangement/stores';
import { addClip, createTrack, setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, getHandlerMap, macroStore, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    registerProductionCommandHandlers,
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
import { midiStore } from '#/modules/MIDI/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type ArrangementTrackEvents = {
    'track.removed': { trackId: string };
    'track.selectionChanged': { trackId: string | null; previousTrackId: string | null };
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function trackById(trackId: string): Track | undefined {
    return trackStore.value?.tracks.find((track) => track.id === trackId);
}

function trackOrder(): string[] {
    return trackStore.value?.tracks.map((track) => track.id) ?? [];
}

function seedProjectTracks(): void {
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [
            { ...createTrack({ id: 't-1', name: 'Track 1', kind: 'midi' }), color: '#111111' },
            { ...createTrack({ id: 't-2', name: 'Track 2', kind: 'midi' }), color: '#222222' },
            { ...createTrack({ id: 't-3', name: 'Track 3', kind: 'audio' }), color: '#333333' },
        ],
        selectedTrackId: 't-1',
    });
}

describe('autoOrganizeProject conflict guards and undo/redo', () => {
    let unsubscribeFromNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        fillCommandRegisteredPorts();
        fillAudioEngineToken();
        const notificationEventBus = createEventBus<NotificationEvents>();
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', () => undefined);
        setNotificationEventBus(notificationEventBus);
        setArrangementEventBus(createEventBus<ArrangementTrackEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('autoOrganizeProject conflict guards');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        automationStore.set({ lanes: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        markerStore.set({ markers: [], sections: [] });
        seedProjectTracks();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        unsubscribeFromNotifications();
        unsubscribeFromNotifications = () => undefined;
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('exposes canReportConflict, validate, and canReapplyAfterDivergence', () => {
        const action = {
            type: 'autoOrganizeProject' as const,
            payload: { tracks: [{ trackId: 't-1', newName: 'Kick' }] },
        };
        const handler = getHandlerMap().autoOrganizeProject;
        expect(handler?.canReportConflict).toBe(true);
        expect(handler?.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);
        expect(handler?.canReapplyAfterDivergence?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
    });

    it('round-trips rename, color, and multi-folder grouping through undo, redo, and undo', async () => {
        const beforeOrder = trackOrder();
        await executeAppAction({
            type: 'autoOrganizeProject',
            payload: {
                tracks: [
                    { trackId: 't-1', newName: 'Kick', color: '#aa0000', folderName: 'Drums' },
                    { trackId: 't-3', newName: 'Snare Mic', color: '#00aa00', folderName: 'Drums' },
                    { trackId: 't-2', newName: 'Sub', color: '#0000aa', folderName: 'Bass' },
                ],
            },
        });

        const organizedOrder = trackOrder();
        const drumsFolder = trackStore.value?.tracks.find((track) => track.kind === 'folder' && track.name === 'Drums');
        const bassFolder = trackStore.value?.tracks.find((track) => track.kind === 'folder' && track.name === 'Bass');
        if (!drumsFolder || !bassFolder) {
            throw new Error('Expected Drums and Bass folders to be created');
        }
        expect(trackById('t-1')).toMatchObject({ name: 'Kick', color: '#aa0000', parentId: drumsFolder.id });
        expect(trackById('t-3')).toMatchObject({ name: 'Snare Mic', color: '#00aa00', parentId: drumsFolder.id });
        expect(trackById('t-2')).toMatchObject({ name: 'Sub', color: '#0000aa', parentId: bassFolder.id });

        expect((await undo()).headConsumed).toBe(true);
        expect(trackOrder()).toEqual(beforeOrder);
        expect(trackById('t-1')).toMatchObject({ name: 'Track 1', color: '#111111', parentId: null });
        expect(trackById('t-2')).toMatchObject({ name: 'Track 2', color: '#222222', parentId: null });
        expect(trackById('t-3')).toMatchObject({ name: 'Track 3', color: '#333333', parentId: null });

        await redo();
        expect(trackOrder()).toEqual(organizedOrder);
        expect(trackById(drumsFolder.id)?.kind).toBe('folder');
        expect(trackById(bassFolder.id)?.kind).toBe('folder');
        expect(trackById('t-1')).toMatchObject({ name: 'Kick', color: '#aa0000', parentId: drumsFolder.id });
        expect(trackById('t-3')).toMatchObject({ name: 'Snare Mic', color: '#00aa00', parentId: drumsFolder.id });
        expect(trackById('t-2')).toMatchObject({ name: 'Sub', color: '#0000aa', parentId: bassFolder.id });
        expect(undoHistoryStore.value?.future).toHaveLength(0);

        expect((await undo()).headConsumed).toBe(true);
        expect(trackOrder()).toEqual(beforeOrder);
        expect(trackById(drumsFolder.id)).toBeUndefined();
        expect(trackById(bassFolder.id)).toBeUndefined();
    });

    it('conflicts on undo when a collaborator renames or recolors an organized track', async () => {
        await executeAppAction({
            type: 'autoOrganizeProject',
            payload: { tracks: [{ trackId: 't-1', newName: 'Kick', color: '#aa0000' }] },
        });
        setTrackStoreState({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) =>
                track.id === 't-1' ? { ...track, name: 'Peer Kick', color: '#ff9900' } : track
            ),
        });

        const beforeUndoTracks = structuredClone(trackStore.value);
        const beforeUndoOrder = trackOrder();
        const beforeUndoPast = structuredClone(undoHistoryStore.value?.past);

        const result = await undo({ stepOverConflicts: false });
        expect(result.headConsumed).toBe(false);
        expect(trackStore.value).toEqual(beforeUndoTracks);
        expect(trackOrder()).toEqual(beforeUndoOrder);
        expect(undoHistoryStore.value?.past).toEqual(beforeUndoPast);
    });

    it('rejects payloads that mix non-empty tracks with guarded replay fields', async () => {
        const mixedAction = {
            type: 'autoOrganizeProject' as const,
            payload: {
                tracks: [{ trackId: 't-1', newName: 'Mixed' }],
                expectedTracks: [{ trackId: 't-1', name: 'Track 1', color: '#111111', parentId: null }],
                replacementTracks: [{ trackId: 't-1', name: 'Kick', color: '#111111', parentId: null }],
            },
        };
        const handler = getHandlerMap().autoOrganizeProject;
        expect(handler?.canReapplyAfterDivergence?.(mixedAction, { actions: [mixedAction], actionIndex: 0 })).toBe(
            false
        );
        expect(handler?.validate?.(mixedAction, { actions: [mixedAction], actionIndex: 0 })).toBe(false);
        expect(await handler?.execute(mixedAction)).toEqual({ status: 'conflict' });
        expect(trackById('t-1')?.name).toBe('Track 1');
    });

    it('conflicts on undo when a collaborator adds content, references, or mix changes to a created folder', async () => {
        const scenarios = [
            'clip',
            'device',
            'midiFx',
            'send',
            'alternativeClip',
            'child',
            'routing',
            'midiOutputTrackId',
            'automationLane',
            'folderMixProp',
        ] as const;
        for (const scenario of scenarios) {
            seedProjectTracks();
            automationStore.set({ lanes: [] });
            clearUndoHistory();
            await executeAppAction({
                type: 'autoOrganizeProject',
                payload: { tracks: [{ trackId: 't-1', folderName: 'Drums' }] },
            });
            const folder = trackStore.value?.tracks.find((track) => track.kind === 'folder');
            if (!folder) {
                throw new Error(`Expected folder for scenario ${scenario}`);
            }

            if (scenario === 'clip') {
                addClip({ id: 'folder-clip', trackId: folder.id, startBeat: 0, endBeat: 4, name: 'C', type: 'midi' });
            } else if (scenario === 'device') {
                setTrackStoreState({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.map((track) => {
                        if (track.id !== folder.id) {
                            return track;
                        }
                        return {
                            ...track,
                            devices: [
                                {
                                    id: 'folder-dev',
                                    name: 'EQ',
                                    type: 'eq',
                                    bypassed: false,
                                    parameterValues: {},
                                },
                            ],
                        };
                    }),
                });
            } else if (scenario === 'midiFx') {
                setTrackStoreState({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.map((track) => {
                        if (track.id !== folder.id) {
                            return track;
                        }
                        return {
                            ...track,
                            midiFx: [
                                {
                                    id: 'folder-midifx',
                                    name: 'Arp',
                                    type: 'arp',
                                    bypassed: false,
                                    parameterValues: {},
                                },
                            ],
                        };
                    }),
                });
            } else if (scenario === 'send') {
                setTrackStoreState({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.map((track) => {
                        if (track.id !== folder.id) {
                            return track;
                        }
                        return {
                            ...track,
                            sends: [{ busId: 't-2', level: 0.5, preFader: false }],
                        };
                    }),
                });
            } else if (scenario === 'alternativeClip') {
                const canonicalFolder = sanitizeTrackSnapshot({
                    tracks: [
                        {
                            ...folder,
                            alternatives: [
                                {
                                    id: 'alt-folder',
                                    name: 'Alt',
                                    clips: [
                                        {
                                            id: 'alt-clip',
                                            trackId: folder.id,
                                            startBeat: 0,
                                            endBeat: 4,
                                            name: 'Alt Clip',
                                            type: 'midi',
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                    selectedTrackId: null,
                }).tracks[0]!;
                setTrackStoreState({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.map((track) => (track.id === folder.id ? canonicalFolder : track)),
                });
            } else if (scenario === 'child') {
                const peerTrack = {
                    ...createTrack({ id: 't-peer', name: 'Peer Child', kind: 'midi' }),
                    parentId: folder.id,
                };
                setTrackStoreState({
                    ...trackStore.value!,
                    tracks: [...trackStore.value!.tracks, peerTrack],
                });
            } else if (scenario === 'routing') {
                setTrackStoreState({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.map((track) =>
                        track.id === 't-2' ? { ...track, outputId: folder.id } : track
                    ),
                });
            } else if (scenario === 'midiOutputTrackId') {
                setTrackStoreState({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.map((track) =>
                        track.id === 't-2' ? { ...track, midiOutputTrackId: folder.id } : track
                    ),
                });
            } else if (scenario === 'automationLane') {
                automationStore.set({
                    lanes: [
                        {
                            id: 'lane-folder',
                            trackId: folder.id,
                            parameterId: 'gain',
                            parameterName: 'Gain',
                            points: [],
                            objects: [],
                            visible: true,
                            enabled: true,
                            collapsed: false,
                            minValue: 0,
                            maxValue: 1,
                        },
                    ],
                });
            } else {
                setTrackStoreState({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.map((track) =>
                        track.id === folder.id ? { ...track, muted: true } : track
                    ),
                });
            }

            const beforeTracks = structuredClone(trackStore.value);
            const beforePast = structuredClone(undoHistoryStore.value?.past);
            const result = await undo({ stepOverConflicts: false });
            expect(result.headConsumed, scenario).toBe(false);
            expect(trackStore.value, scenario).toEqual(beforeTracks);
            expect(undoHistoryStore.value?.past, scenario).toEqual(beforePast);
        }
    });

    it('rejects mismatched track orders and cyclic or non-folder parentId links', async () => {
        const handler = getHandlerMap().autoOrganizeProject;
        const mismatchedOrderAction = {
            type: 'autoOrganizeProject' as const,
            payload: {
                tracks: [],
                expectedTracks: [{ trackId: 't-1', name: 'Track 1', color: '#111111', parentId: null }],
                replacementTracks: [{ trackId: 't-1', name: 'Kick', color: '#111111', parentId: null }],
                expectedTrackOrder: ['t-1', 't-2'],
                replacementTrackOrder: ['t-1', 't-3'],
            },
        };
        expect(
            handler?.canReapplyAfterDivergence?.(mismatchedOrderAction, {
                actions: [mismatchedOrderAction],
                actionIndex: 0,
            })
        ).toBe(false);
        expect(await handler?.execute(mismatchedOrderAction)).toEqual({ status: 'conflict' });

        // Non-folder parentId must refuse.
        const nonFolderParentAction = {
            type: 'autoOrganizeProject' as const,
            payload: {
                tracks: [],
                expectedTracks: [{ trackId: 't-1', name: 'Track 1', color: '#111111', parentId: null }],
                replacementTracks: [{ trackId: 't-1', name: 'Track 1', color: '#111111', parentId: 't-2' }],
            },
        };
        expect(await handler?.execute(nonFolderParentAction)).toEqual({ status: 'conflict' });

        // Cyclic folder parentIds must refuse.
        const folderA = { ...createTrack({ id: 'f-a', name: 'A', kind: 'folder' }), parentId: null };
        const folderB = { ...createTrack({ id: 'f-b', name: 'B', kind: 'folder' }), parentId: 'f-a' };
        setTrackStoreState({ ...defaultTrackState, tracks: [folderA, folderB], selectedTrackId: 'f-a' });
        const cycleAction = {
            type: 'autoOrganizeProject' as const,
            payload: {
                tracks: [],
                expectedTracks: [{ trackId: 'f-a', name: 'A', color: folderA.color, parentId: null }],
                replacementTracks: [{ trackId: 'f-a', name: 'A', color: folderA.color, parentId: 'f-b' }],
            },
        };
        const beforeTracks = structuredClone(trackStore.value);
        expect(await handler?.execute(cycleAction)).toEqual({ status: 'conflict' });
        expect(trackStore.value).toEqual(beforeTracks);

        // Removing a folder while omitting its live child from replacementTracks must refuse.
        seedProjectTracks();
        await executeAppAction({
            type: 'autoOrganizeProject',
            payload: { tracks: [{ trackId: 't-1', folderName: 'Drums' }] },
        });
        const liveFolder = trackStore.value?.tracks.find((track) => track.kind === 'folder');
        if (!liveFolder) {
            throw new Error('Expected created Drums folder');
        }
        const removeWithoutReparenting = {
            type: 'autoOrganizeProject' as const,
            payload: {
                tracks: [],
                expectedFolders: [
                    {
                        folderId: liveFolder.id,
                        name: liveFolder.name,
                        color: liveFolder.color,
                        parentId: liveFolder.parentId,
                        childIds: ['t-1'],
                        trackJson: JSON.stringify(liveFolder),
                    },
                ],
                removeFolderIds: [liveFolder.id],
            },
        };
        const beforeOmittedChildTracks = structuredClone(trackStore.value);
        expect(await handler?.execute(removeWithoutReparenting)).toEqual({ status: 'conflict' });
        expect(trackStore.value).toEqual(beforeOmittedChildTracks);
    });

    it('conflicts on redo when a collaborator edits a track or collides with a created folder ID', async () => {
        await executeAppAction({
            type: 'autoOrganizeProject',
            payload: { tracks: [{ trackId: 't-1', newName: 'Kick', folderName: 'Drums' }] },
        });
        const folder = trackStore.value?.tracks.find((track) => track.kind === 'folder');
        if (!folder) {
            throw new Error('Expected created folder');
        }
        expect((await undo()).headConsumed).toBe(true);

        // Case 1: Collaborator renames t-1 between undo and redo.
        setTrackStoreState({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) =>
                track.id === 't-1' ? { ...track, name: 'Peer Rename' } : track
            ),
        });
        const beforeEditRedoTracks = structuredClone(trackStore.value);
        const beforeEditRedoFuture = structuredClone(undoHistoryStore.value?.future);
        await redo({ stepOverConflicts: false });
        expect(trackStore.value).toEqual(beforeEditRedoTracks);
        expect(undoHistoryStore.value?.future).toEqual(beforeEditRedoFuture);

        // Case 2: Revert t-1 rename and collide with the created folder id.
        setTrackStoreState({
            ...trackStore.value!,
            tracks: [
                ...trackStore.value!.tracks.map((track) =>
                    track.id === 't-1' ? { ...track, name: 'Track 1' } : track
                ),
                createTrack({ id: folder.id, name: 'Collaborator Track', kind: 'audio' }),
            ],
        });
        const beforeCollideRedoTracks = structuredClone(trackStore.value);
        const beforeCollideRedoFuture = structuredClone(undoHistoryStore.value?.future);
        await redo({ stepOverConflicts: false });
        expect(trackStore.value).toEqual(beforeCollideRedoTracks);
        expect(undoHistoryStore.value?.future).toEqual(beforeCollideRedoFuture);
    });

    it('still undoes autoOrganizeProject cleanly when an unrelated collaborator track was added afterward', async () => {
        await executeAppAction({
            type: 'autoOrganizeProject',
            payload: { tracks: [{ trackId: 't-1', newName: 'Kick', color: '#aa0000', folderName: 'Drums' }] },
        });
        const peerTrack = { ...createTrack({ id: 't-peer', name: 'Peer Synth', kind: 'midi' }), color: '#999999' };
        setTrackStoreState({
            ...trackStore.value!,
            tracks: [...trackStore.value!.tracks, peerTrack],
        });

        expect((await undo()).headConsumed).toBe(true);
        expect(trackOrder()).toEqual(['t-1', 't-2', 't-3', 't-peer']);
        expect(trackById('t-1')).toMatchObject({ name: 'Track 1', color: '#111111', parentId: null });
        expect(trackById('t-peer')).toMatchObject({ name: 'Peer Synth', color: '#999999' });
    });

    it('steps undo over a conflicted autoOrganizeProject entry onto an earlier valid edit', async () => {
        await executeAppAction({ type: 'renameTrack', payload: { trackId: 't-2', name: 'Sub Renamed' } });
        await executeAppAction({
            type: 'autoOrganizeProject',
            payload: { tracks: [{ trackId: 't-1', newName: 'Kick', color: '#aa0000' }] },
        });

        // Diverge t-1 so undo of autoOrganizeProject conflicts and steps onto t-2 rename edit.
        setTrackStoreState({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) =>
                track.id === 't-1' ? { ...track, name: 'Peer Name' } : track
            ),
        });

        expect((await undo()).headConsumed).toBe(false);
        expect(trackById('t-2')?.name).toBe('Track 2');
        expect(trackById('t-1')?.name).toBe('Peer Name');
        expect(
            undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(['autoOrganizeProject']);
        expect(
            undoHistoryStore.value?.future.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(['renameTrack']);
    });

    it('steps redo over a conflicted autoOrganizeProject entry onto a valid edit behind it', async () => {
        await executeAppAction({
            type: 'autoOrganizeProject',
            payload: { tracks: [{ trackId: 't-1', newName: 'Kick', color: '#aa0000' }] },
        });
        await executeAppAction({ type: 'renameTrack', payload: { trackId: 't-2', name: 'Sub Renamed' } });

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);

        // Diverge t-1 so redo of autoOrganizeProject conflicts and steps onto t-2 rename edit.
        setTrackStoreState({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) =>
                track.id === 't-1' ? { ...track, name: 'Peer Name' } : track
            ),
        });

        await redo();
        expect(trackById('t-2')?.name).toBe('Sub Renamed');
        expect(trackById('t-1')?.name).toBe('Peer Name');
        expect(
            undoHistoryStore.value?.future.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(['autoOrganizeProject']);
    });
});
