import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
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
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { LEGACY_MIDI_PROBABILITY_SEED, midiStore } from '#/modules/MIDI/stores';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Track } from '../../../models/Track';
import { trackStore } from '../../../stores/trackStore';
import { ArrangementEventBus, setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const notifyUserMock = vi.hoisted(() => vi.fn());
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifyUserMock,
}));

class NoopArrangementEventBus extends ArrangementEventBus {
    async emit(): Promise<void> {}
}

// Restoring a removed track re-arms its committed input monitoring and rebuilds
// its live strip; jsdom has no audio graph. The subject is project truth.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getAudioContext: vi.fn(() => ({ currentTime: 0, sampleRate: 48000 })),
    getAudioDevices: vi.fn(() => Promise.resolve([])),
    getTrackAnalyser: vi.fn(() => null),
    getMasterAnalyser: vi.fn(() => null),
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
}));

vi.mock('../../../useCases/projectTrackToLiveStrip', () => ({
    projectTrackToLiveStrip: vi.fn(),
}));

vi.mock('../../../useCases/device/applyDeviceChainRuntimeDelta', () => ({
    applyDeviceChainRuntimeDelta: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
}));

const pluginHostMocks = vi.hoisted(() => ({
    activateExternalPlugin: vi.fn(),
    unloadPlugin: vi.fn(),
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    activateExternalPlugin: pluginHostMocks.activateExternalPlugin,
    unloadPlugin: pluginHostMocks.unloadPlugin,
    unloadPluginCarryingLiveState: pluginHostMocks.unloadPlugin,
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

type PeerMidiNote = {
    id: string;
    pitch: number;
    startBeat: number;
    duration: number;
    velocity: number;
};

type RootDocument = {
    tracks: { tracks: Track[] };
    midi: {
        notesByClipId: Record<string, PeerMidiNote[]>;
        ccByClipId: Record<string, unknown[]>;
        pitchBendByClipId: Record<string, unknown[]>;
    };
};

function track(trackId = 'track-1'): Track | undefined {
    return trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
}

/** A collaborator's write reaching this client: merged into the local root document as the sync route does. */
function applyPeerChange(change: (doc: RootDocument) => void): void {
    const current = getCrdtDoc<RootDocument>('root');
    if (!current) {
        throw new Error('Expected the root document');
    }
    const peer = Automerge.change(Automerge.clone(current), (draft) => {
        change(draft);
    });
    replaceCrdtDocInLineage({ id: 'root', doc: Automerge.merge(Automerge.clone(current), peer) });
    projectCrdtToStores();
}

function peerTrack(doc: RootDocument, trackId = 'track-1'): Track {
    const found = doc.tracks.tracks.find((candidate) => candidate.id === trackId);
    if (!found) {
        throw new Error(`Expected the peer document to hold ${trackId}`);
    }
    return found;
}

/** A collaborator deleting one track. */
function deletePeerTrack(trackId: string): void {
    applyPeerChange((doc) => {
        const index = doc.tracks.tracks.findIndex((candidate) => candidate.id === trackId);
        if (index < 0) {
            throw new Error(`Expected the peer document to hold ${trackId}`);
        }
        doc.tracks.tracks.splice(index, 1);
    });
}

function documentTrackIds(): string[] {
    const doc = getCrdtDoc<RootDocument>('root');
    if (!doc) {
        throw new Error('Expected the root document');
    }
    return doc.tracks.tracks.map((candidate) => candidate.id);
}

function documentTrack(trackId: string): Track | undefined {
    return getCrdtDoc<RootDocument>('root')?.tracks.tracks.find((track) => track.id === trackId);
}

function storeTrackIds(): string[] | undefined {
    return trackStore.value?.tracks.map((candidate) => candidate.id);
}

function seedTracks(tracks: Track[]): void {
    trackStore.set({ tracks, selectedTrackId: tracks[0]?.id ?? null, ghostClips: [] });
    flushAutomergeStorageWrites();
}

function dummyTrack(overrides: Partial<Track> = {}): Track {
    const id = overrides.id ?? 'track-1';
    return TrackDummy.create({
        activeAlternativeId: `alt-${id}`,
        alternatives: [{ id: `alt-${id}`, name: 'Alternative 1', clips: [] }],
        ...overrides,
    });
}

function seedMidiNotes(notesByClipId: Record<string, PeerMidiNote[]>): void {
    midiStore.set({
        probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
        notesByClipId,
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
}

function removeTrack(): Promise<void> {
    return executeAppAction({ type: 'removeTrack', payload: { trackId: 'track-1' } }, { source: 'manual' });
}

describe('removeTrack redo snapshot after a collaborator edit', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillAudioEngineToken();
        fillCrdtDocumentRegisteredPorts();
        initInputMonitoringProjectAccess();
        pluginHostMocks.activateExternalPlugin.mockReset();
        pluginHostMocks.unloadPlugin.mockReset();
        pluginHostMocks.activateExternalPlugin.mockReturnValue(Promise.resolve({ status: 'active' }));
        pluginHostMocks.unloadPlugin.mockResolvedValue(undefined);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('remove track redo snapshot integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        setArrangementEventBus(new NoopArrangementEventBus());
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        seedMidiNotes({});
        seedTracks([dummyTrack({ id: 'track-1', name: 'Keys', kind: 'audio' })]);
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it("restores a track whose clip id a survivor's active alternative stale copy still names", async () => {
        const movedClip = ClipDummy.create({ id: 'clip-moved', trackId: 'track-b' });
        seedTracks([
            dummyTrack({
                id: 'track-a',
                name: 'Keys',
                kind: 'audio',
                clips: [],
                activeAlternativeId: 'alt-track-a',
                alternatives: [
                    {
                        id: 'alt-track-a',
                        name: 'Alternative 1',
                        clips: [{ ...movedClip, trackId: 'track-a' }],
                    },
                ],
            }),
            dummyTrack({ id: 'track-b', name: 'Pad', kind: 'audio', clips: [movedClip] }),
        ]);

        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'track-b' } }, { source: 'manual' });
        expect(track('track-b')).toBeUndefined();

        await undo();

        expect(track('track-b')?.clips.map((clip) => clip.id)).toEqual(['clip-moved']);
    });

    it('restores every display field a collaborator changed between undo and redo', async () => {
        await removeTrack();
        await undo();

        applyPeerChange((doc) => {
            const peer = peerTrack(doc);
            peer.hidden = true;
            peer.collapsed = true;
            peer.height = 164;
            peer.disabled = true;
            peer.notes = 'Collaborator notes';
        });

        const expected = structuredClone(track());
        expect(expected).toMatchObject({
            hidden: true,
            collapsed: true,
            height: 164,
            disabled: true,
            notes: 'Collaborator notes',
        });

        await redo();
        expect(track()).toBeUndefined();

        await undo();

        expect(track()).toEqual(expected);
    });

    it('restores the clips and MIDI data a collaborator changed between undo and redo', async () => {
        const audioClip = ClipDummy.create({
            id: 'clip-audio',
            trackId: 'track-1',
            name: 'Drums',
            startBeat: 0,
            endBeat: 4,
        });
        const midiClip = ClipDummy.create({
            id: 'clip-midi',
            trackId: 'track-1',
            name: 'Lead',
            startBeat: 4,
            endBeat: 8,
            type: 'midi',
        });
        seedMidiNotes({
            'clip-midi': [{ id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
        });
        seedTracks([dummyTrack({ id: 'track-1', name: 'Keys', kind: 'audio', clips: [audioClip, midiClip] })]);

        await removeTrack();
        await undo();

        applyPeerChange((doc) => {
            const peer = peerTrack(doc);
            const kept = peer.clips.find((clip) => clip.id === 'clip-midi');
            if (!kept) {
                throw new Error('Expected the peer document to hold clip-midi');
            }
            kept.name = 'Lead (collaborator)';
            kept.startBeat = 5;
            kept.endBeat = 9;
            kept.gain = 0.35;
            kept.muted = true;
            kept.fadeInBeats = 0.5;
            const removedIndex = peer.clips.findIndex((clip) => clip.id === 'clip-audio');
            if (removedIndex < 0) {
                throw new Error('Expected the peer document to hold clip-audio');
            }
            peer.clips.splice(removedIndex, 1);
            peer.clips.push(
                ClipDummy.create({
                    id: 'clip-peer-added',
                    trackId: 'track-1',
                    name: 'Peer added',
                    startBeat: 12,
                    endBeat: 16,
                })
            );
            const notes = doc.midi.notesByClipId['clip-midi'];
            if (!notes) {
                throw new Error('Expected the peer document to hold clip-midi notes');
            }
            notes[0]!.velocity = 64;
            notes.push({ id: 'note-peer', pitch: 67, startBeat: 1, duration: 2, velocity: 90 });
        });

        const expectedTrack = structuredClone(track());
        const expectedNotes = structuredClone(midiStore.value?.notesByClipId['clip-midi']);
        expect(expectedTrack?.clips.map((clip) => clip.id)).toEqual(['clip-midi', 'clip-peer-added']);
        expect(expectedNotes).toHaveLength(2);

        await redo();
        expect(track()).toBeUndefined();

        await undo();

        expect(track()).toEqual(expectedTrack);
        expect(midiStore.value?.notesByClipId['clip-midi']).toEqual(expectedNotes);
    });

    it('restores a sibling track routing a collaborator changed between undo and redo', async () => {
        seedTracks([
            dummyTrack({ id: 'track-1', name: 'Bus', kind: 'bus' }),
            dummyTrack({ id: 'track-2', name: 'Keys', kind: 'audio', outputId: 'track-1' }),
        ]);

        await removeTrack();
        await undo();
        expect(track('track-2')?.outputId).toBe('track-1');

        applyPeerChange((doc) => {
            peerTrack(doc, 'track-2').outputId = 'master';
        });
        expect(track('track-2')?.outputId).toBe('master');

        await redo();
        expect(track('track-1')).toBeUndefined();

        await undo();

        expect(track('track-2')?.outputId).toBe('master');
    });

    it('restores a grouped two-track removal in order with its sibling routing after redo and undo', async () => {
        seedTracks([
            dummyTrack({ id: 'track-a', name: 'Bus', kind: 'bus' }),
            dummyTrack({ id: 'track-b', name: 'Keys', kind: 'audio', outputId: 'track-a' }),
            dummyTrack({ id: 'track-c', name: 'Pad', kind: 'audio' }),
        ]);

        const result = await executeAppActionBatch(
            [
                { type: 'removeTrack', payload: { trackId: 'track-a' } },
                { type: 'removeTrack', payload: { trackId: 'track-b' } },
            ],
            { groupId: 'remove-two-tracks', groupLabel: 'Remove 2 tracks' }
        );
        expect(result).toMatchObject({ status: 'committed' });
        expect(trackStore.value?.tracks.map((candidate) => candidate.id)).toEqual(['track-c']);

        await undo();
        expect(trackStore.value?.tracks.map((candidate) => candidate.id)).toEqual(['track-a', 'track-b', 'track-c']);
        expect(track('track-b')?.outputId).toBe('track-a');

        applyPeerChange((doc) => {
            peerTrack(doc, 'track-a').notes = 'Collaborator notes';
            peerTrack(doc, 'track-b').hidden = true;
        });
        expect(track('track-a')?.notes).toBe('Collaborator notes');

        await redo();
        expect(trackStore.value?.tracks.map((candidate) => candidate.id)).toEqual(['track-c']);

        await undo();

        expect(trackStore.value?.tracks.map((candidate) => candidate.id)).toEqual(['track-a', 'track-b', 'track-c']);
        expect(track('track-b')?.outputId).toBe('track-a');
        expect(track('track-a')?.notes).toBe('Collaborator notes');
        expect(track('track-b')?.hidden).toBe(true);
    });

    it('refuses to redo the removal of a track a collaborator deleted, and undo leaves it deleted', async () => {
        await removeTrack();
        await undo();
        deletePeerTrack('track-1');

        await redo();
        expect(notifyUserMock).toHaveBeenCalledWith(expect.stringContaining('Cannot redo'), 'warning');

        await undo();

        expect(documentTrackIds()).toEqual([]);
        expect(storeTrackIds()).toEqual([]);
    });

    it('refuses a whole grouped redo when a collaborator deleted its second track', async () => {
        seedTracks([
            dummyTrack({ id: 'track-a', name: 'Bass', kind: 'audio' }),
            dummyTrack({ id: 'track-b', name: 'Keys', kind: 'audio' }),
            dummyTrack({ id: 'track-c', name: 'Pad', kind: 'audio' }),
        ]);
        const result = await executeAppActionBatch(
            [
                { type: 'removeTrack', payload: { trackId: 'track-a' } },
                { type: 'removeTrack', payload: { trackId: 'track-b' } },
            ],
            { groupId: 'remove-two-tracks', groupLabel: 'Remove 2 tracks' }
        );
        expect(result).toMatchObject({ status: 'committed' });
        await undo();
        deletePeerTrack('track-b');

        await redo();

        expect(notifyUserMock).toHaveBeenCalledWith(expect.stringContaining('Cannot redo'), 'warning');
        expect(documentTrackIds()).toEqual(['track-a', 'track-c']);
        expect(storeTrackIds()).toEqual(['track-a', 'track-c']);

        await undo();

        expect(documentTrackIds()).toEqual(['track-a', 'track-c']);
        expect(storeTrackIds()).toEqual(['track-a', 'track-c']);
    });

    it('clears and restores a surviving source MIDI route when its destination is removed', async () => {
        seedTracks([
            dummyTrack({ id: 'track-src', name: 'Arp', kind: 'midi', midiOutputTrackId: 'track-dst' }),
            dummyTrack({ id: 'track-dst', name: 'Piano', kind: 'midi' }),
        ]);

        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'track-dst' } }, { source: 'manual' });
        expect(track('track-dst')).toBeUndefined();
        expect(track('track-src')?.midiOutputTrackId).toBeNull();

        await undo();
        expect(track('track-dst')).toBeDefined();
        expect(track('track-src')?.midiOutputTrackId).toBe('track-dst');

        await redo();
        expect(track('track-dst')).toBeUndefined();
        expect(track('track-src')?.midiOutputTrackId).toBeNull();
    });

    it('refuses to undo a destination removal that would close a MIDI output cycle', async () => {
        seedTracks([
            dummyTrack({ id: 'track-a', name: 'Arp', kind: 'midi', midiOutputTrackId: 'track-b' }),
            dummyTrack({ id: 'track-b', name: 'Piano', kind: 'midi', midiOutputTrackId: 'track-c' }),
            dummyTrack({ id: 'track-c', name: 'Strings', kind: 'midi' }),
        ]);

        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'track-b' } }, { source: 'manual' });
        expect(track('track-b')).toBeUndefined();
        expect(track('track-a')?.midiOutputTrackId).toBeNull();

        applyPeerChange((doc) => {
            peerTrack(doc, 'track-c').midiOutputTrackId = 'track-a';
        });
        notifyUserMock.mockClear();

        const result = await undo();

        expect(result.headConsumed).toBe(false);
        expect(documentTrackIds()).toEqual(['track-a', 'track-c']);
        expect(track('track-b')).toBeUndefined();
        expect(track('track-a')?.midiOutputTrackId).toBeNull();
        expect(track('track-c')?.midiOutputTrackId).toBe('track-a');
        expect(documentTrack('track-b')).toBeUndefined();
        expect(documentTrack('track-a')?.midiOutputTrackId).toBeNull();
        expect(documentTrack('track-c')?.midiOutputTrackId).toBe('track-a');
        expect(notifyUserMock).toHaveBeenCalledWith(
            'Cannot undo "Remove track "Piano"": project state has changed',
            'warning'
        );
    });

    it('refuses to undo a removal when the restored MIDI route points at a concurrently deleted track', async () => {
        seedTracks([
            dummyTrack({ id: 'track-src', name: 'Arp', kind: 'midi' }),
            dummyTrack({ id: 'track-dst', name: 'Piano', kind: 'midi', midiOutputTrackId: 'track-out' }),
            dummyTrack({ id: 'track-out', name: 'Strings', kind: 'midi' }),
        ]);

        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'track-dst' } }, { source: 'manual' });
        expect(track('track-dst')).toBeUndefined();
        deletePeerTrack('track-out');
        expect(track('track-out')).toBeUndefined();
        notifyUserMock.mockClear();

        const result = await undo();

        expect(result.headConsumed).toBe(false);
        expect(documentTrackIds()).toEqual(['track-src']);
        expect(documentTrack('track-dst')).toBeUndefined();
        expect(track('track-dst')).toBeUndefined();
        expect(track('track-src')?.midiOutputTrackId).toBeNull();
        expect(notifyUserMock).toHaveBeenCalledWith(
            'Cannot undo "Remove track "Piano"": project state has changed',
            'warning'
        );
    });
});
