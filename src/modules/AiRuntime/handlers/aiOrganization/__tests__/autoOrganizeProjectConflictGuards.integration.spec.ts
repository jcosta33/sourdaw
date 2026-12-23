import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, markerStore, trackStore, type Track } from '#/modules/Arrangement/stores';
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

        const result = await undo({ stepOverConflicts: false });
        expect(result.headConsumed).toBe(false);
        expect(trackById('t-1')).toMatchObject({ name: 'Peer Kick', color: '#ff9900' });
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

    it('conflicts on undo when a collaborator adds a clip, device, midiFx, send, child track, or incoming routing to a created folder', async () => {
        const scenarios = ['clip', 'device', 'midiFx', 'send', 'child', 'routing'] as const;
        for (const scenario of scenarios) {
            seedProjectTracks();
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
            } else if (scenario === 'child') {
                const peerTrack = {
                    ...createTrack({ id: 't-peer', name: 'Peer Child', kind: 'midi' }),
                    parentId: folder.id,
                };
                setTrackStoreState({
                    ...trackStore.value!,
                    tracks: [...trackStore.value!.tracks, peerTrack],
                });
            } else {
                setTrackStoreState({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.map((track) =>
                        track.id === 't-2' ? { ...track, outputId: folder.id } : track
                    ),
                });
            }

            const result = await undo({ stepOverConflicts: false });
            expect(result.headConsumed, scenario).toBe(false);
            expect(trackById(folder.id), scenario).toBeDefined();
        }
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

        // Collision with the created folder id.
        const colliding = createTrack({ id: folder.id, name: 'Collaborator Track', kind: 'audio' });
        setTrackStoreState({
            ...trackStore.value!,
            tracks: [...trackStore.value!.tracks, colliding],
        });
        await redo({ stepOverConflicts: false });
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(trackById(folder.id)?.name).toBe('Collaborator Track');
        expect(trackById('t-1')?.name).toBe('Track 1');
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
