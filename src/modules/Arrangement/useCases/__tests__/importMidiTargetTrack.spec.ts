import { beforeEach, describe, expect, it, vi } from 'vitest';

import { REDO_NOT_APPLIED } from '#/modules/Command/useCases';
import * as midiUseCases from '#/modules/MIDI/useCases';
import { getMidiStoreState, setMidiStoreState } from '#/modules/MIDI/useCases';
import { defaultTransportState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { type Track, type TrackKind, type TrackStoreState, trackStore } from '../../stores/trackStore';
import { importMidiFile } from '../importMidiFile';

type PushUndoEntry = (label: string, undo: () => void, redo: () => unknown) => void;
type ReadMidiFileResult = Awaited<ReturnType<typeof import('#/modules/MIDI/useCases').readMidiFile>>;
const emptyTiming = { format: 0, ticksPerBeat: 480, events: [], complete: true } satisfies ReadMidiFileResult['timing'];

const mocks = vi.hoisted(() => ({
    notifyUser: vi.fn(),
    pushUndoEntry: vi.fn<PushUndoEntry>(),
    readMidiFile: vi.fn(),
    setTrackState: vi.fn<(state: TrackStoreState) => void>(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    pushUndoEntry: mocks.pushUndoEntry,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('../setTrackState', () => ({
    setTrackState: mocks.setTrackState,
}));

const existingNote = {
    id: 'note-existing',
    pitch: 48,
    startBeat: 0,
    duration: 1,
    velocity: 100,
};

const importedNote = {
    id: 'note-imported',
    pitch: 60,
    startBeat: 2,
    duration: 0.5,
    velocity: 110,
};

const singleTrackParse = {
    declaredTrackCount: 1,
    tracks: [{ name: 'Imported', notes: [importedNote], ccs: [], endTick: 960 }],
    truncated: false,
    timing: emptyTiming,
};

const incompatibleTargetKinds: TrackKind[] = ['audio', 'bus'];

function getRequiredTrack(trackId: string): Track {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    if (!track) {
        throw new Error(`Expected track ${trackId} to exist`);
    }
    return track;
}

function getUndoCallbacks(): { label: string; undo: () => void; redo: () => unknown } {
    const entry = mocks.pushUndoEntry.mock.calls[0];
    if (!entry) {
        throw new TypeError('Expected the import to register an undo entry');
    }
    return { label: entry[0], undo: entry[1], redo: entry[2] };
}

function createTargetMidiTrack(): Track {
    const preExistingClip = ClipDummy.create({
        id: 'existing-clip',
        trackId: 'target-midi',
        type: 'midi',
        name: 'Existing Part',
    });
    return TrackDummy.create({
        id: 'target-midi',
        name: 'Lead Synth',
        kind: 'midi',
        color: '#123456',
        clips: [preExistingClip],
    });
}

describe('importMidiFile target track', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
        vi.spyOn(midiUseCases, 'readMidiFile').mockImplementation(mocks.readMidiFile);
        trackStore.set({ tracks: [], selectedTrackId: null });
        transportStore.set(defaultTransportState);
        timeSignatureMapStore.set({ changes: [] });
        setMidiStoreState({
            notesByClipId: { 'existing-clip': [existingNote] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        mocks.readMidiFile.mockResolvedValue(singleTrackParse);
        mocks.setTrackState.mockImplementation((state: TrackStoreState) => {
            trackStore.set(state);
        });
    });

    it('imports a single-track MIDI file onto the compatible target track and supports undo and redo', async () => {
        const targetTrack = createTargetMidiTrack();
        const otherTrack = TrackDummy.create({ id: 'other-track', name: 'Other', kind: 'midi' });
        trackStore.set({ tracks: [targetTrack, otherTrack], selectedTrackId: 'target-midi' });

        const outcome = await importMidiFile(new File([], 'import.mid'), {
            shouldContinue: () => true,
            targetTrackId: 'target-midi',
        });

        expect(outcome).toBe('completed');
        expect(trackStore.value?.tracks).toHaveLength(2);
        const targetAfterImport = getRequiredTrack('target-midi');
        expect(targetAfterImport.name).toBe('Lead Synth');
        expect(targetAfterImport.kind).toBe('midi');
        expect(targetAfterImport.color).toBe('#123456');
        expect(targetAfterImport.devices).toEqual(targetTrack.devices);
        expect(targetAfterImport.alternatives).toEqual(targetTrack.alternatives);
        expect(targetAfterImport.clips).toHaveLength(2);
        expect(targetAfterImport.clips[0]).toEqual(targetTrack.clips[0]);
        const importedClip = targetAfterImport.clips[1];
        if (!importedClip) {
            throw new Error('Expected an imported clip on the target track');
        }
        expect(importedClip).toMatchObject({
            trackId: 'target-midi',
            name: 'Imported',
            startBeat: 0,
            endBeat: 4,
            type: 'midi',
        });
        expect(importedClip.id).not.toBe('existing-clip');
        expect(getMidiStoreState()?.notesByClipId[importedClip.id]).toEqual([importedNote]);
        expect(getMidiStoreState()?.notesByClipId['existing-clip']).toEqual([existingNote]);
        expect(trackStore.value?.selectedTrackId).toBe('target-midi');

        const { label, undo, redo } = getUndoCallbacks();
        expect(label).toBe('Import MIDI: Imported');

        const concurrentClip = ClipDummy.create({
            id: 'concurrent-clip',
            trackId: 'target-midi',
            type: 'midi',
            name: 'Concurrent Part',
        });
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) => {
                if (track.id !== 'target-midi') {
                    return track;
                }
                return { ...track, clips: [...track.clips, concurrentClip] };
            }),
            selectedTrackId: 'target-midi',
        });

        undo();

        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['target-midi', 'other-track']);
        expect(getRequiredTrack('target-midi').clips.map((clip) => clip.id)).toEqual([
            'existing-clip',
            'concurrent-clip',
        ]);
        expect(getRequiredTrack('target-midi').name).toBe('Lead Synth');
        expect(trackStore.value?.selectedTrackId).toBe('target-midi');
        expect(getMidiStoreState()?.notesByClipId[importedClip.id]).toBeUndefined();
        expect(getMidiStoreState()?.notesByClipId['existing-clip']).toEqual([existingNote]);

        expect(redo()).toBeUndefined();

        expect(getRequiredTrack('target-midi').clips.map((clip) => clip.id)).toEqual([
            'existing-clip',
            'concurrent-clip',
            importedClip.id,
        ]);
        expect(getRequiredTrack('target-midi').clips[2]).toEqual(importedClip);
        expect(getMidiStoreState()?.notesByClipId[importedClip.id]).toEqual([importedNote]);
        expect(getMidiStoreState()?.notesByClipId['existing-clip']).toEqual([existingNote]);
        expect(trackStore.value?.selectedTrackId).toBe('target-midi');
    });

    it('returns REDO_NOT_APPLIED when the imported clip ID is already used after undo', async () => {
        const targetTrack = createTargetMidiTrack();
        const otherTrack = TrackDummy.create({ id: 'other-track', name: 'Other', kind: 'midi' });
        trackStore.set({ tracks: [targetTrack, otherTrack], selectedTrackId: 'target-midi' });

        await importMidiFile(new File([], 'import.mid'), { shouldContinue: () => true, targetTrackId: 'target-midi' });
        const importedClip = getRequiredTrack('target-midi').clips[1];
        if (!importedClip) {
            throw new Error('Expected an imported clip on the target track');
        }
        const { undo, redo } = getUndoCallbacks();
        undo();

        const conflictClip = ClipDummy.create({
            id: importedClip.id,
            trackId: 'other-track',
            type: 'midi',
        });
        trackStore.set({
            tracks: [targetTrack, { ...otherTrack, clips: [conflictClip] }],
            selectedTrackId: 'target-midi',
        });

        expect(redo()).toBe(REDO_NOT_APPLIED);
        expect(getRequiredTrack('target-midi').clips.map((clip) => clip.id)).toEqual(['existing-clip']);
        expect(getRequiredTrack('other-track').clips).toEqual([conflictClip]);
        expect(getMidiStoreState()?.notesByClipId[importedClip.id]).toBeUndefined();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Failed to redo MIDI import for "import.mid" - track or clip IDs now conflict',
            'error'
        );
    });

    it('returns REDO_NOT_APPLIED without recreating the target track when it was removed after undo', async () => {
        const targetTrack = createTargetMidiTrack();
        const otherTrack = TrackDummy.create({ id: 'other-track', name: 'Other', kind: 'midi' });
        trackStore.set({ tracks: [targetTrack, otherTrack], selectedTrackId: 'target-midi' });

        await importMidiFile(new File([], 'import.mid'), { shouldContinue: () => true, targetTrackId: 'target-midi' });
        const importedClip = getRequiredTrack('target-midi').clips[1];
        if (!importedClip) {
            throw new Error('Expected an imported clip on the target track');
        }
        const { undo, redo } = getUndoCallbacks();
        undo();
        trackStore.set({ tracks: [otherTrack], selectedTrackId: 'other-track' });

        expect(redo()).toBe(REDO_NOT_APPLIED);
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['other-track']);
        expect(getMidiStoreState()?.notesByClipId[importedClip.id]).toBeUndefined();
    });

    it('falls back to creating a new track when the target track was removed before apply', async () => {
        trackStore.set({ tracks: [createTargetMidiTrack()], selectedTrackId: 'target-midi' });
        mocks.readMidiFile.mockImplementationOnce(async () => {
            trackStore.set({ tracks: [], selectedTrackId: null });
            return singleTrackParse;
        });

        const outcome = await importMidiFile(new File([], 'import.mid'), {
            shouldContinue: () => true,
            targetTrackId: 'target-midi',
        });

        expect(outcome).toBe('completed');
        expect(trackStore.value?.tracks).toHaveLength(1);
        const newTrack = trackStore.value?.tracks[0];
        if (!newTrack) {
            throw new Error('Expected fallback track creation');
        }
        expect(newTrack.id).not.toBe('target-midi');
        expect(newTrack.kind).toBe('midi');
        expect(newTrack.name).toBe('Imported');
        expect(newTrack.clips).toHaveLength(1);
        expect(newTrack.clips[0]?.trackId).toBe(newTrack.id);
        expect(getMidiStoreState()?.notesByClipId[newTrack.clips[0]?.id ?? '']).toEqual([importedNote]);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry.mock.calls[0]?.[0]).toBe('Import MIDI: Imported');
    });

    it('creates new tracks for a multi-track MIDI file and leaves the target track clips untouched', async () => {
        const targetTrack = createTargetMidiTrack();
        trackStore.set({ tracks: [targetTrack], selectedTrackId: 'target-midi' });
        mocks.readMidiFile.mockResolvedValue({
            declaredTrackCount: 2,
            tracks: [
                { name: 'One', notes: [importedNote], ccs: [], endTick: 960 },
                { name: 'Two', notes: [existingNote], ccs: [], endTick: 960 },
            ],
            truncated: false,
            timing: emptyTiming,
        });

        const outcome = await importMidiFile(new File([], 'multi.mid'), {
            shouldContinue: () => true,
            targetTrackId: 'target-midi',
        });

        expect(outcome).toBe('completed');
        expect(trackStore.value?.tracks).toHaveLength(3);
        expect(getRequiredTrack('target-midi')).toEqual(targetTrack);
        const createdTracks = (trackStore.value?.tracks ?? []).slice(1);
        expect(createdTracks.map((track) => track.name)).toEqual(['One', 'Two']);
        expect(createdTracks.map((track) => track.kind)).toEqual(['midi', 'midi']);
        expect(createdTracks.every((track) => track.clips.length === 1)).toBe(true);
        expect(mocks.pushUndoEntry.mock.calls[0]?.[0]).toBe('Import MIDI: 2 MIDI tracks');
    });

    it('creates a new track when targetTrackId is omitted', async () => {
        const targetTrack = createTargetMidiTrack();
        trackStore.set({ tracks: [targetTrack], selectedTrackId: 'target-midi' });

        const outcome = await importMidiFile(new File([], 'import.mid'), { shouldContinue: () => true });

        expect(outcome).toBe('completed');
        expect(trackStore.value?.tracks).toHaveLength(2);
        expect(getRequiredTrack('target-midi')).toEqual(targetTrack);
        const createdTrack = trackStore.value?.tracks[1];
        if (!createdTrack) {
            throw new Error('Expected a newly created MIDI track');
        }
        expect(createdTrack.id).not.toBe('target-midi');
        expect(createdTrack.kind).toBe('midi');
        expect(createdTrack.clips).toHaveLength(1);
        expect(getMidiStoreState()?.notesByClipId[createdTrack.clips[0]?.id ?? '']).toEqual([importedNote]);
    });

    it.each(incompatibleTargetKinds)(
        'falls back to creating a new MIDI track when the target track kind is incompatible (%s)',
        async (kind) => {
            const incompatibleClip = ClipDummy.create({
                id: 'existing-clip',
                trackId: 'incompatible-target',
                type: 'audio',
            });
            const incompatibleTrack = TrackDummy.create({
                id: 'incompatible-target',
                name: 'Incompatible',
                kind,
                clips: [incompatibleClip],
            });
            trackStore.set({ tracks: [incompatibleTrack], selectedTrackId: 'incompatible-target' });

            const outcome = await importMidiFile(new File([], 'import.mid'), {
                shouldContinue: () => true,
                targetTrackId: 'incompatible-target',
            });

            expect(outcome).toBe('completed');
            expect(trackStore.value?.tracks).toHaveLength(2);
            expect(getRequiredTrack('incompatible-target')).toEqual(incompatibleTrack);
            const createdTrack = trackStore.value?.tracks[1];
            if (!createdTrack) {
                throw new Error('Expected a newly created MIDI track');
            }
            expect(createdTrack.id).not.toBe('incompatible-target');
            expect(createdTrack.kind).toBe('midi');
            expect(createdTrack.clips).toHaveLength(1);
            expect(getMidiStoreState()?.notesByClipId[createdTrack.clips[0]?.id ?? '']).toEqual([importedNote]);
        }
    );

    it('allocates a different clip ID when the first generated candidate collides with an existing clip', async () => {
        const firstUuid = '11111111-1111-4111-8111-111111111111';
        const secondUuid = '22222222-2222-4222-8222-222222222222';
        const collidingClipId = `clip-${firstUuid}`;
        const targetTrack = TrackDummy.create({
            id: 'target-midi',
            name: 'Lead Synth',
            kind: 'midi',
            clips: [ClipDummy.create({ id: collidingClipId, trackId: 'target-midi', type: 'midi' })],
        });
        trackStore.set({ tracks: [targetTrack], selectedTrackId: 'target-midi' });
        setMidiStoreState({
            notesByClipId: { [collidingClipId]: [existingNote] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const uuidSpy = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(firstUuid).mockReturnValueOnce(secondUuid);

        const outcome = await importMidiFile(new File([], 'import.mid'), {
            shouldContinue: () => true,
            targetTrackId: 'target-midi',
        });

        expect(outcome).toBe('completed');
        expect(trackStore.value?.tracks).toHaveLength(1);
        const targetAfter = getRequiredTrack('target-midi');
        expect(targetAfter.clips).toHaveLength(2);
        expect(targetAfter.clips[0]).toEqual(targetTrack.clips[0]);
        expect(targetAfter.clips[1]?.id).toBe(`clip-${secondUuid}`);
        expect(uuidSpy).toHaveBeenCalledTimes(2);
        expect(getMidiStoreState()?.notesByClipId[`clip-${secondUuid}`]).toEqual([importedNote]);
        expect(getMidiStoreState()?.notesByClipId[collidingClipId]).toEqual([existingNote]);
        uuidSpy.mockRestore();
    });
});
