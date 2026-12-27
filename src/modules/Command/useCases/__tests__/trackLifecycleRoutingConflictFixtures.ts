import { expect } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { createCrdtDoc, registerCrdtStorageRuntime, removeCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { getCommandHandler } from '../getCommandHandler';

import { type Slice1DivergedFixture } from './drumPreviewBranchConflictFixtures';

type TrackStoreSnapshot = typeof trackStore.value;

function snapshotTracks(): TrackStoreSnapshot {
    return trackStore.value ? structuredClone(trackStore.value) : null;
}

function restoreTracks(saved: TrackStoreSnapshot): void {
    setTrackStoreState(saved ?? { ...defaultTrackState, tracks: [] });
}

function makeTracks(tracks: Track[], selectedTrackId: string | null = tracks[0]?.id ?? null) {
    return { ...defaultTrackState, tracks, selectedTrackId };
}

function initCrdtTracks(tracks: Track[], selectedTrackId: string | null = tracks[0]?.id ?? null): void {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    setTrackStoreState(makeTracks(tracks, selectedTrackId));
    flushAutomergeStorageWrites();
}

function createFixture(options: {
    title: string;
    actionType: Slice1DivergedFixture['actionType'];
    setup: () => AppAction | Promise<AppAction>;
    reason?: string;
    useCrdt?: boolean;
}): Slice1DivergedFixture {
    let saved: TrackStoreSnapshot = null;
    let beforeRefusal: TrackStoreSnapshot = null;
    const fixture: Slice1DivergedFixture = {
        title: options.title,
        actionType: options.actionType,
        createDivergedAction: async () => {
            saved = snapshotTracks();
            if (options.useCrdt) {
                initCrdtTracks([]);
            }
            const action = await options.setup();
            beforeRefusal = snapshotTracks();
            return action;
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value).toEqual(beforeRefusal);
        },
        cleanup: () => {
            if (options.useCrdt) {
                flushAutomergeStorageWrites();
                removeCrdtDoc('root');
            }
            restoreTracks(saved);
            saved = null;
            beforeRefusal = null;
        },
    };
    if (options.reason !== undefined) {
        return { ...fixture, reason: options.reason };
    }
    return fixture;
}

function makeStemImportAction(folderId: string, stemTrackId: string, clipId: string): AppAction {
    return {
        type: 'importStemSet',
        payload: {
            selectionId: 'sel-conflict',
            groupName: 'Stems',
            projectTempo: 120,
            folderId,
            folderColor: '#336699',
            folderAlternativeId: `${folderId}-alt`,
            stems: [
                {
                    stemId: `${stemTrackId}-stem`,
                    sourceName: 'Kick.wav',
                    role: 'kick',
                    sourceTempo: 120,
                    durationSeconds: 2,
                    sourceBytes: 1024,
                    decodedBytes: 4096,
                    audioBufferId: 'buf-kick',
                    trackId: stemTrackId,
                    trackName: 'Kick Stem',
                    trackGain: 1,
                    trackPan: 0,
                    trackColor: '#ff5500',
                    trackAlternativeId: `${stemTrackId}-alt`,
                    clipId,
                },
            ],
        },
    };
}

function executeDescribeAndWrite(action: AppAction): AppAction {
    const handler = getCommandHandler(action);
    if (!handler) {
        throw new Error(`Expected registered handler for ${action.type}`);
    }
    const described = handler.describe(action);
    const result = handler.execute(action);
    if (result instanceof Promise || result?.status !== 'written') {
        throw new Error(`Expected synchronous written setup for ${action.type}`);
    }
    if (!described.inverseAction) {
        throw new Error(`Expected inverseAction for ${action.type}`);
    }
    return described.inverseAction;
}

function renameLiveTrack(trackId: string, name: string): void {
    const state = trackStore.value;
    if (!state) {
        throw new Error('Expected live trackStore state');
    }
    setTrackStoreState({
        ...state,
        tracks: state.tracks.map((track) => (track.id === trackId ? { ...track, name } : track)),
    });
}

export const TRACK_LIFECYCLE_ROUTING_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    createFixture({
        title: 'addTrack refuses when the prepared track id already exists',
        actionType: 'addTrack',
        setup: () => {
            setTrackStoreState(makeTracks([createTrack({ id: 't-existing', name: 'Existing', kind: 'audio' })]));
            return { type: 'addTrack', payload: { id: 't-existing', name: 'Colliding', kind: 'audio' } };
        },
    }),
    createFixture({
        title: 'createBus refuses when expectedAbsentTrackNames is already claimed',
        actionType: 'createBus',
        setup: () => {
            setTrackStoreState(makeTracks([createTrack({ id: 'bus-live', name: 'Reverb', kind: 'bus' })]));
            return {
                type: 'createBus',
                payload: { name: 'Reverb', busId: 'bus-new', expectedAbsentTrackNames: ['Reverb'] },
            };
        },
    }),
    createFixture({
        title: 'createFolder refuses when folderTrackId already exists',
        actionType: 'createFolder',
        setup: () => {
            setTrackStoreState(makeTracks([createTrack({ id: 'folder-existing', name: 'Folder', kind: 'folder' })]));
            return { type: 'createFolder', payload: { name: 'Dup Folder', folderTrackId: 'folder-existing' } };
        },
    }),
    createFixture({
        title: 'duplicateTrack refuses when the source track does not exist',
        actionType: 'duplicateTrack',
        setup: () => {
            setTrackStoreState(makeTracks([createTrack({ id: 't-1', name: 'Audio 1', kind: 'audio' })]));
            return { type: 'duplicateTrack', payload: { trackId: 't-missing', targetTrackId: 't-dup' } };
        },
    }),
    createFixture({
        title: 'removeTrack refuses when expectedMuted diverges from the live track',
        actionType: 'removeTrack',
        setup: () => {
            setTrackStoreState(
                makeTracks([{ ...createTrack({ id: 't-1', name: 'Kick', kind: 'audio' }), muted: true }])
            );
            return { type: 'removeTrack', payload: { trackId: 't-1', expectedMuted: false } };
        },
    }),
    createFixture({
        title: 'removeAllTracks refuses when expectedTrackIds diverges from live removable tracks',
        actionType: 'removeAllTracks',
        setup: () => {
            setTrackStoreState(
                makeTracks([
                    createTrack({ id: 't-1', name: 'Kick', kind: 'audio' }),
                    createTrack({ id: 't-peer', name: 'Peer', kind: 'audio' }),
                ])
            );
            return { type: 'removeAllTracks', payload: { expectedTrackIds: ['t-1'] } };
        },
    }),
    createFixture({
        title: 'discardCreatedTrack refuses when the created track diverged from its guard',
        actionType: 'discardCreatedTrack',
        useCrdt: true,
        setup: () => {
            const inverse = executeDescribeAndWrite({
                type: 'addTrack',
                payload: { id: 't-created', name: 'Created', kind: 'audio' },
            });
            renameLiveTrack('t-created', 'Edited by peer');
            return inverse;
        },
    }),
    createFixture({
        title: 'discardCreatedTracks refuses when a created folder diverged from its guard',
        actionType: 'discardCreatedTracks',
        useCrdt: true,
        setup: () => {
            const inverse = executeDescribeAndWrite({
                type: 'createFolder',
                payload: { name: 'Drums', folderTrackId: 'folder-created' },
            });
            renameLiveTrack('folder-created', 'Edited Folder');
            return inverse;
        },
    }),
    createFixture({
        title: 'restoreTracks refuses when a track in the batch already exists',
        actionType: 'restoreTracks',
        setup: () => {
            setTrackStoreState(makeTracks([createTrack({ id: 't-1', name: 'Kick', kind: 'audio' })]));
            const removeAll: AppAction = { type: 'removeAllTracks', payload: undefined };
            const inverse = getCommandHandler(removeAll)?.describe(removeAll).inverseAction;
            if (!inverse || inverse.type !== 'restoreTracks') {
                throw new Error('Expected restoreTracks inverse from removeAllTracks');
            }
            return inverse;
        },
    }),
    createFixture({
        title: 'importStemSet refuses when the destination folder id already exists',
        actionType: 'importStemSet',
        setup: () => {
            setTrackStoreState(makeTracks([createTrack({ id: 'stem-folder', name: 'Existing', kind: 'folder' })]));
            return makeStemImportAction('stem-folder', 'stem-1', 'stem-clip-1');
        },
    }),
    createFixture({
        title: 'discardImportedStemSet refuses when an imported stem diverged from its guard',
        actionType: 'discardImportedStemSet',
        useCrdt: true,
        setup: () => {
            const inverse = executeDescribeAndWrite(makeStemImportAction('stem-folder-2', 'stem-2', 'stem-clip-2'));
            renameLiveTrack('stem-2', 'Peer Renamed Stem');
            return inverse;
        },
    }),
    createFixture({
        title: 'reorderTrack refuses when expectedIndex diverges from the live track index',
        actionType: 'reorderTrack',
        setup: () => {
            setTrackStoreState(
                makeTracks([
                    createTrack({ id: 't-0', name: 'Zero', kind: 'audio' }),
                    createTrack({ id: 't-1', name: 'One', kind: 'audio' }),
                    createTrack({ id: 't-2', name: 'Two', kind: 'audio' }),
                ])
            );
            return { type: 'reorderTrack', payload: { trackId: 't-2', newIndex: 0, expectedIndex: 1 } };
        },
    }),
    createFixture({
        title: 'groupTracks refuses when expectedParents diverges from live parent membership',
        actionType: 'groupTracks',
        setup: () => {
            setTrackStoreState(
                makeTracks([
                    createTrack({ id: 'f-peer', name: 'Peer Folder', kind: 'folder' }),
                    createTrack({ id: 't-1', name: 'Kick', kind: 'audio', parentId: 'f-peer' }),
                ])
            );
            return {
                type: 'groupTracks',
                payload: {
                    trackIds: ['t-1'],
                    name: 'Drums',
                    folderTrackId: 'f-new',
                    expectedParents: [{ trackId: 't-1', parentId: null }],
                },
            };
        },
    }),
    createFixture({
        title: 'ungroupTracks refuses when expectedParents diverges from live folder children',
        actionType: 'ungroupTracks',
        setup: () => {
            setTrackStoreState(
                makeTracks([
                    createTrack({ id: 'f-1', name: 'Drums', kind: 'folder' }),
                    createTrack({ id: 't-1', name: 'Kick', kind: 'audio', parentId: 'f-1' }),
                    createTrack({ id: 't-peer', name: 'Hat', kind: 'audio', parentId: 'f-1' }),
                ])
            );
            return {
                type: 'ungroupTracks',
                payload: { groupId: 'f-1', expectedParents: [{ trackId: 't-1', parentId: 'f-1' }] },
            };
        },
    }),
    createFixture({
        title: 'foldTrack refuses when expectedFolded diverges from the live folder state',
        actionType: 'foldTrack',
        setup: () => {
            setTrackStoreState(
                makeTracks([{ ...createTrack({ id: 'f-1', name: 'Drums', kind: 'folder' }), collapsed: true }])
            );
            return { type: 'foldTrack', payload: { trackId: 'f-1', folded: true, expectedFolded: false } };
        },
    }),
    createFixture({
        title: 'restoreTrackGroupMemberships refuses when live groupId diverges from expected',
        actionType: 'restoreTrackGroupMemberships',
        setup: () => {
            setTrackStoreState(
                makeTracks([{ ...createTrack({ id: 't-1', name: 'Kick', kind: 'audio' }), groupId: 'g-peer' }])
            );
            return {
                type: 'restoreTrackGroupMemberships',
                payload: {
                    expected: [{ trackId: 't-1', groupId: 'g-old' }],
                    replacement: [{ trackId: 't-1', groupId: null }],
                },
            };
        },
    }),
    createFixture({
        title: 'setTrackOutput refuses when expectedOutputId diverges from the live track output',
        actionType: 'setTrackOutput',
        setup: () => {
            setTrackStoreState(
                makeTracks([
                    { ...createTrack({ id: 't-1', name: 'Kick', kind: 'audio' }), outputId: 'bus-peer' },
                    createTrack({ id: 'bus-peer', name: 'Peer Bus', kind: 'bus' }),
                    createTrack({ id: 'bus-target', name: 'Target Bus', kind: 'bus' }),
                ])
            );
            return {
                type: 'setTrackOutput',
                payload: { trackId: 't-1', outputId: 'bus-target', expectedOutputId: 'master' },
            };
        },
    }),
    createFixture({
        title: 'setTrackInput refuses when expectedInputId diverges from the live track input',
        actionType: 'setTrackInput',
        setup: () => {
            setTrackStoreState(
                makeTracks([{ ...createTrack({ id: 't-1', name: 'Vox', kind: 'audio' }), inputId: 'in-peer' }])
            );
            return {
                type: 'setTrackInput',
                payload: { trackId: 't-1', inputId: 'in-new', expectedInputId: 'in-old' },
            };
        },
    }),
    createFixture({
        title: 'restoreTrackInput refuses when live inputId diverges from expected',
        actionType: 'restoreTrackInput',
        setup: () => {
            setTrackStoreState(
                makeTracks([{ ...createTrack({ id: 't-1', name: 'Vox', kind: 'audio' }), inputId: 'in-peer' }])
            );
            return {
                type: 'restoreTrackInput',
                payload: { trackId: 't-1', expected: 'in-old', replacement: 'in-prev' },
            };
        },
    }),
    createFixture({
        title: 'setMidiOutput refuses when expectedMidiOutputTrackId diverges from live routing',
        actionType: 'setMidiOutput',
        setup: () => {
            setTrackStoreState(
                makeTracks([
                    {
                        ...createTrack({ id: 't-midi', name: 'Keys', kind: 'midi' }),
                        midiOutputTrackId: 'dest-peer',
                    },
                    createTrack({ id: 'dest-peer', name: 'Peer', kind: 'midi' }),
                    createTrack({ id: 'dest-new', name: 'New', kind: 'midi' }),
                ])
            );
            return {
                type: 'setMidiOutput',
                payload: {
                    trackId: 't-midi',
                    destinationTrackId: 'dest-new',
                    expectedMidiOutputTrackId: null,
                },
            };
        },
    }),
    createFixture({
        title: 'clearMidiOutput refuses when expectedMidiOutputTrackId diverges from live routing',
        actionType: 'clearMidiOutput',
        setup: () => {
            setTrackStoreState(
                makeTracks([
                    {
                        ...createTrack({ id: 't-midi', name: 'Keys', kind: 'midi' }),
                        midiOutputTrackId: 'dest-peer',
                    },
                    createTrack({ id: 'dest-peer', name: 'Peer', kind: 'midi' }),
                ])
            );
            return {
                type: 'clearMidiOutput',
                payload: { trackId: 't-midi', expectedMidiOutputTrackId: 'dest-old' },
            };
        },
    }),
    createFixture({
        title: 'restoreMidiOutput refuses when live midiOutputTrackId diverges from expected',
        actionType: 'restoreMidiOutput',
        setup: () => {
            setTrackStoreState(
                makeTracks([
                    {
                        ...createTrack({ id: 't-midi', name: 'Keys', kind: 'midi' }),
                        midiOutputTrackId: 'dest-peer',
                    },
                    createTrack({ id: 'dest-peer', name: 'Peer', kind: 'midi' }),
                ])
            );
            return {
                type: 'restoreMidiOutput',
                payload: { trackId: 't-midi', expected: 'dest-old', replacement: null },
            };
        },
    }),
    createFixture({
        title: 'restoreTrack refuses when the captured track already exists live',
        actionType: 'restoreTrack',
        setup: () => {
            setTrackStoreState(makeTracks([createTrack({ id: 't-1', name: 'Kick', kind: 'audio' })]));
            const remove: AppAction = { type: 'removeTrack', payload: { trackId: 't-1' } };
            const inverse = getCommandHandler(remove)?.describe(remove).inverseAction;
            if (!inverse || inverse.type !== 'restoreTrack') {
                throw new Error('Expected restoreTrack inverse from removeTrack');
            }
            return inverse;
        },
    }),
];
