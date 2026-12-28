import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { automationStore } from '#/modules/Automation/stores';
import {
    clearHandlerRegistry,
    macroStore,
    registerHandlerMap,
    undoHistoryStore,
    undoStore,
} from '#/modules/Command/stores';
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
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import { LEGACY_MIDI_PROBABILITY_SEED, midiStore } from '#/modules/MIDI/stores';
import { projectSyncopatedArpeggio } from '#/modules/MIDI/useCases';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip, type Track } from '../../../models/Track';
import { __resetGainEnvelopesForTest } from '../../../stores/gainEnvelopeStore';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { warpStateStore } from '../../../stores/warpStates';
import { addClip } from '../../../useCases/clip/addClip';
import { createTrack } from '../../../useCases/createTrack';
import { setTrackStoreState } from '../../../useCases/setTrackStoreState';
import { handleSplitClip } from '../handleSplitClip';

type RootWithTracks = { tracks: { tracks: Track[] } };

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function makeAudioBuffer(samples: Float32Array, sampleRate = 48_000): AudioBuffer {
    const data = new Float32Array(samples);
    return {
        duration: data.length / sampleRate,
        length: data.length,
        numberOfChannels: 1,
        sampleRate,
        copyFromChannel: (destination, channelNumber, startInChannel = 0) => {
            if (channelNumber !== 0) {
                throw new RangeError('Only channel 0 exists');
            }
            destination.set(data.subarray(startInChannel, startInChannel + destination.length));
        },
        copyToChannel: (source, channelNumber, startInChannel = 0) => {
            if (channelNumber !== 0) {
                throw new RangeError('Only channel 0 exists');
            }
            data.set(source, startInChannel);
        },
        getChannelData: (channelNumber) => {
            if (channelNumber !== 0) {
                throw new RangeError('Only channel 0 exists');
            }
            return data;
        },
    };
}

function makeStripSilenceBuffer(): AudioBuffer {
    // 300 BPM, 50 Hz => 10 samples/beat. 20 beats = 200 samples.
    // Loud on beats [0..4) and [6..10), silence on beats [4..6).
    const samples = new Float32Array(200);
    for (let i = 0; i < 40; i++) {
        samples[i] = i % 2 === 0 ? 0.8 : -0.8;
    }
    for (let i = 60; i < 100; i++) {
        samples[i] = i % 2 === 0 ? 0.8 : -0.8;
    }
    return makeAudioBuffer(samples, 50);
}

function makeToneBuffer(sampleCount = 4800, amplitude = 0.5, sampleRate = 48_000): AudioBuffer {
    const samples = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
        samples[i] = i % 2 === 0 ? amplitude : -amplitude;
    }
    return makeAudioBuffer(samples, sampleRate);
}

function mutateClip(clipId: string, updater: (clip: Clip) => void): void {
    flushAutomergeStorageWrites();
    mutateCrdtDoc<RootWithTracks>({
        id: 'root',
        changeFn: (doc) => {
            for (const track of doc.tracks.tracks) {
                const clip = track.clips.find((candidate) => candidate.id === clipId);
                if (clip) {
                    updater(clip);
                }
            }
        },
    });
    trackStore.hydrate();
}

function mutateTrack(trackId: string, updater: (track: Track) => void): void {
    flushAutomergeStorageWrites();
    mutateCrdtDoc<RootWithTracks>({
        id: 'root',
        changeFn: (doc) => {
            const track = doc.tracks.tracks.find((candidate) => candidate.id === trackId);
            if (track) {
                updater(track);
            }
        },
    });
    trackStore.hydrate();
}

function seedAudioTrack(clips: Clip[]): void {
    const track = TrackDummy.create({ id: 'track-1', name: 'Audio', kind: 'audio', clips });
    setTrackStoreState({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    flushAutomergeStorageWrites();
}

function seedMidiTrack(clips: Clip[], notesByClipId: Record<string, MidiClipNoteSnapshot[]>): void {
    const track = createTrack({ id: 'track-1', name: 'MIDI', kind: 'midi', withoutDefaultDevice: true });
    setTrackStoreState({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    for (const clip of clips) {
        addClip({
            id: clip.id,
            trackId: track.id,
            name: clip.name,
            startBeat: clip.startBeat,
            endBeat: clip.endBeat,
            type: 'midi',
            midiOffsetBeats: clip.midiOffsetBeats,
        });
    }
    midiStore.set({
        probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
        notesByClipId: structuredClone(notesByClipId),
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
}

function buildGuardedArpeggiate(clipId: string, sourceNotes: MidiClipNoteSnapshot[]): AppAction {
    const projection = projectSyncopatedArpeggio({ notes: sourceNotes });
    if (!projection) {
        throw new Error('Expected syncopated arpeggio projection');
    }
    const addedNotes = projection.addedNotes.map((note, index) => ({ id: `arp-${String(index)}`, ...note }));
    return {
        type: 'arpeggiate',
        payload: {
            clipId,
            expectedTrackId: 'track-1',
            trackName: 'MIDI',
            expectedTrackFrozen: false,
            clipName: 'Chord Clip',
            expectedClipLocked: false,
            expectedNotes: structuredClone(sourceNotes),
            addedNotes,
        },
    };
}

const SOURCE_CHORD: MidiClipNoteSnapshot[] = [
    { id: 'n-c', pitch: 60, startBeat: 0, duration: 2, velocity: 100, channel: 0 },
    { id: 'n-e', pitch: 64, startBeat: 0, duration: 2, velocity: 90, channel: 0 },
];

describe('clip processing conflict guards and atomic batches', () => {
    let notifications: NotifyPayload[] = [];
    let unsubscribeFromNotifications: () => void = () => undefined;
    const buffers = new Map<string, AudioBuffer>();

    beforeEach(() => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        Container.clear();
        const bus = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        notifications = [];
        unsubscribeFromNotifications = bus.on('ui.notify', (n) => {
            notifications.push(n);
        });
        setNotificationEventBus(bus);

        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clip processing conflict guards');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();

        clearHandlerRegistry();
        for (const map of getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true })) {
            registerHandlerMap(map);
        }
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        transportStore.set({ ...defaultTransportState, tempo: 120, isPlaying: false, isRecording: false });
        tempoMapStore.set({ changes: [] });
        takeLaneStore.set({ lanes: [] });
        automationStore.set({ lanes: [] });
        warpStateStore.set({ states: {} });
        __resetGainEnvelopesForTest();
        midiStore.set({
            probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        buffers.clear();
        vi.spyOn(audioBufferCache, 'get').mockImplementation((id) => buffers.get(id));
        vi.spyOn(audioBufferCache, 'set').mockImplementation((id, buffer) => {
            buffers.set(id, buffer);
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        unsubscribeFromNotifications();
        Container.clear();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        automationStore.set({ lanes: [] });
        warpStateStore.set({ states: {} });
        __resetGainEnvelopesForTest();
        midiStore.set({
            probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        buffers.clear();
        transportStore.set(defaultTransportState);
        tempoMapStore.set({ changes: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('steps over a conflicted crossfadeClips entry on undo without overwriting diverged state', async () => {
        seedAudioTrack([
            ClipDummy.create({ id: 'c1', color: '#111111', startBeat: 0, endBeat: 4, fadeInBeats: 0, fadeOutBeats: 0 }),
            ClipDummy.create({ id: 'c2', startBeat: 4, endBeat: 8, fadeInBeats: 0, fadeOutBeats: 0 }),
        ]);

        // First edit: setClipColor on c1 (clean, earlier, canReportConflict: true)
        await executeAppAction({ type: 'setClipColor', payload: { clipId: 'c1', color: '#22aa44' } });
        // Second edit: crossfade c1/c2
        await executeAppAction({
            type: 'crossfadeClips',
            payload: { clipAId: 'c1', clipBId: 'c2', durationBeats: 1 },
        });
        // Peer diverges c1 endBeat
        mutateClip('c1', (clip) => {
            clip.endBeat = 5.5;
        });

        // One undo retains the conflicted crossfade head, steps over it, and undoes setClipColor.
        const undoResult = await undo();
        expect(undoResult).toMatchObject({ headConsumed: false });
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(trackStore.value?.tracks[0]?.clips[0]?.color).toBe('#111111');
        expect(trackStore.value?.tracks[0]?.clips[0]?.endBeat).toBe(5.5);
    });

    it('steps over a conflicted MIDI slipClipContent entry on undo without overwriting diverged offset', async () => {
        seedMidiTrack(
            [ClipDummy.create({ id: 'm1', name: 'Keys', type: 'midi', startBeat: 0, endBeat: 8, midiOffsetBeats: 0 })],
            { m1: SOURCE_CHORD }
        );
        const originalColor = trackStore.value?.tracks[0]?.clips[0]?.color;

        await executeAppAction({ type: 'setClipColor', payload: { clipId: 'm1', color: '#22aa44' } });
        await executeAppAction({
            type: 'slipClipContent',
            payload: { clipId: 'm1', clipType: 'midi', offset: 1 },
        });
        mutateClip('m1', (clip) => {
            clip.midiOffsetBeats = 3;
        });

        // One undo retains the conflicted MIDI slip head, steps over it, and undoes setClipColor.
        const undoResult = await undo();
        expect(undoResult).toMatchObject({ headConsumed: false });
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(trackStore.value?.tracks[0]?.clips[0]?.color).toBe(originalColor);
        expect(trackStore.value?.tracks[0]?.clips[0]?.midiOffsetBeats).toBe(3);
    });

    it('commits crossfadeClips inside an atomic compensated batch, undoes, redoes, and refuses diverged state cleanly', async () => {
        seedAudioTrack([
            ClipDummy.create({ id: 'c1', startBeat: 0, endBeat: 4, fadeInBeats: 0, fadeOutBeats: 0 }),
            ClipDummy.create({ id: 'c2', startBeat: 4, endBeat: 8, fadeInBeats: 0, fadeOutBeats: 0 }),
        ]);

        const committed = await executeAppActionBatch(
            [{ type: 'crossfadeClips', payload: { clipAId: 'c1', clipBId: 'c2', durationBeats: 1 } }],
            { source: 'prompt', requireCompensation: true }
        );
        expect(committed.status).toBe('committed');
        expect(trackStore.value?.tracks[0]?.clips[0]?.fadeOutBeats).toBe(0.5);

        await undo();
        expect(trackStore.value?.tracks[0]?.clips[0]?.fadeOutBeats).toBe(0);
        await redo();
        expect(trackStore.value?.tracks[0]?.clips[0]?.fadeOutBeats).toBe(0.5);

        // Frozen track refusal must NOT say "Action compensation is not guarded inside an atomic batch"
        mutateTrack('track-1', (track) => {
            track.frozen = true;
        });
        const refused = await executeAppActionBatch(
            [{ type: 'crossfadeClips', payload: { clipAId: 'c1', clipBId: 'c2', durationBeats: 1 } }],
            { source: 'prompt', requireCompensation: true }
        );
        expect(refused.status).toBe('conflicted');
        expect(refused).not.toMatchObject({
            reason: expect.stringContaining('Action compensation is not guarded inside an atomic batch'),
        });
    });

    it('commits stripSilence inside an atomic compensated batch, undoes, redoes, and refuses locked clips cleanly', async () => {
        transportStore.set({ ...defaultTransportState, tempo: 300, isPlaying: false, isRecording: false });
        buffers.set('buf-strip', makeStripSilenceBuffer());
        seedAudioTrack([
            ClipDummy.create({
                id: 's1',
                startBeat: 0,
                endBeat: 10,
                audioBufferId: 'buf-strip',
                audioOffsetBeats: 0,
            }),
        ]);

        const committed = await executeAppActionBatch(
            [{ type: 'stripSilence', payload: { clipId: 's1', threshold: -20, minDuration: 0.1 } }],
            { source: 'prompt', requireCompensation: true }
        );
        expect(committed.status).toBe('committed');
        expect(trackStore.value?.tracks[0]?.clips.length).toBeGreaterThan(1);

        await undo();
        expect(trackStore.value?.tracks[0]?.clips.map((c) => c.id)).toEqual(['s1']);
        await redo();
        expect(trackStore.value?.tracks[0]?.clips.length).toBeGreaterThan(1);

        await undo();
        mutateClip('s1', (clip) => {
            clip.locked = true;
        });
        const refused = await executeAppActionBatch(
            [{ type: 'stripSilence', payload: { clipId: 's1', threshold: -20, minDuration: 0.1 } }],
            { source: 'prompt', requireCompensation: true }
        );
        expect(refused.status).toBe('conflicted');
        expect(refused).not.toMatchObject({
            reason: expect.stringContaining('Action compensation is not guarded inside an atomic batch'),
        });
    });

    it('commits normalizeClip inside an atomic compensated batch with a guarded redo and refuses diverged redo', async () => {
        buffers.set('buf-norm', makeToneBuffer(16, 0.5));
        seedAudioTrack([ClipDummy.create({ id: 'n1', audioBufferId: 'buf-norm', gain: 0.5 })]);

        const committed = await executeAppActionBatch([{ type: 'normalizeClip', payload: { clipId: 'n1' } }], {
            source: 'prompt',
            requireCompensation: true,
        });
        expect(committed.status).toBe('committed');
        expect(trackStore.value?.tracks[0]?.clips[0]?.gain).toBe(2);

        const entry = undoHistoryStore.value?.past[0];
        expect(entry).toMatchObject({
            kind: 'action',
            redoAction: {
                type: 'setClipGain',
                payload: { clipId: 'n1', gain: 2, expectedGain: 0.5 },
            },
        });

        await undo();
        expect(trackStore.value?.tracks[0]?.clips[0]?.gain).toBe(0.5);

        // Diverge gain while undone: guarded redo must refuse and preserve peer gain.
        mutateClip('n1', (clip) => {
            clip.gain = 1.25;
        });
        await redo();
        expect(trackStore.value?.tracks[0]?.clips[0]?.gain).toBe(1.25);
    });

    it('commits guarded arpeggiate inside an atomic compensated batch and refuses diverged notes cleanly', async () => {
        seedMidiTrack([ClipDummy.create({ id: 'a1', name: 'Chord Clip', type: 'midi', startBeat: 0, endBeat: 4 })], {
            a1: SOURCE_CHORD,
        });

        const valid = buildGuardedArpeggiate('a1', SOURCE_CHORD);
        const committed = await executeAppActionBatch([valid], { source: 'prompt', requireCompensation: true });
        expect(committed.status).toBe('committed');
        expect((midiStore.value?.notesByClipId.a1 ?? []).length).toBeGreaterThan(SOURCE_CHORD.length);

        await undo();
        expect(midiStore.value?.notesByClipId.a1).toEqual(SOURCE_CHORD);

        // Diverge notes and retry the stale guarded arpeggiate: must NOT say unguarded compensation.
        const divergedNotes: MidiClipNoteSnapshot[] = [
            { id: 'n-peer', pitch: 67, startBeat: 0, duration: 1, velocity: 80, channel: 0 },
        ];
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: { a1: divergedNotes },
        });
        flushAutomergeStorageWrites();

        const stale = buildGuardedArpeggiate('a1', SOURCE_CHORD);
        const refused = await executeAppActionBatch([stale], { source: 'prompt', requireCompensation: true });
        expect(refused.status).toBe('rejected');
        expect(refused).not.toMatchObject({
            reason: expect.stringContaining('Action compensation is not guarded inside an atomic batch'),
        });
        expect(midiStore.value?.notesByClipId.a1).toEqual(divergedNotes);
        expect(JSON.stringify(getCrdtDoc('root'))).toContain('n-peer');
    });

    it('supports guarded atomic-batch splitClip, glueClips, and reverseClip and steps over conflicts', async () => {
        // splitClip (MIDI)
        seedMidiTrack([ClipDummy.create({ id: 'sp1', name: 'Split Me', type: 'midi', startBeat: 0, endBeat: 8 })], {
            sp1: SOURCE_CHORD,
        });
        const splitResult = await executeAppActionBatch([{ type: 'splitClip', payload: { clipId: 'sp1', beat: 4 } }], {
            source: 'prompt',
            requireCompensation: true,
        });
        expect(splitResult.status).toBe('committed');
        expect(trackStore.value?.tracks[0]?.clips).toHaveLength(2);
        await undo();
        expect(trackStore.value?.tracks[0]?.clips.map((c) => c.id)).toEqual(['sp1']);

        // glueClips (MIDI)
        seedMidiTrack(
            [
                ClipDummy.create({ id: 'g1', name: 'G1', type: 'midi', startBeat: 0, endBeat: 4 }),
                ClipDummy.create({ id: 'g2', name: 'G2', type: 'midi', startBeat: 4, endBeat: 8 }),
            ],
            { g1: SOURCE_CHORD, g2: [] }
        );
        const glueResult = await executeAppActionBatch([{ type: 'glueClips', payload: { clipIds: ['g1', 'g2'] } }], {
            source: 'prompt',
            requireCompensation: true,
        });
        expect(glueResult.status).toBe('committed');
        expect(trackStore.value?.tracks[0]?.clips).toHaveLength(1);
        await undo();
        expect(trackStore.value?.tracks[0]?.clips.map((c) => c.id)).toEqual(['g1', 'g2']);

        // reverseClip (audio)
        const originalAudioBuffer = globalThis.AudioBuffer;
        class FakeAudioBuffer {
            readonly duration: number;
            readonly length: number;
            readonly numberOfChannels: number;
            readonly sampleRate: number;
            private readonly channels: Float32Array[];
            constructor(options: { numberOfChannels?: number; length: number; sampleRate: number }) {
                this.numberOfChannels = options.numberOfChannels ?? 1;
                this.length = options.length;
                this.sampleRate = options.sampleRate;
                this.duration = options.length / options.sampleRate;
                this.channels = Array.from({ length: this.numberOfChannels }, () => new Float32Array(options.length));
            }
            getChannelData(channel: number) {
                return this.channels[channel]!;
            }
            copyFromChannel(destination: Float32Array, channel: number, startInChannel = 0) {
                destination.set(this.channels[channel]!.subarray(startInChannel, startInChannel + destination.length));
            }
            copyToChannel(source: Float32Array, channel: number, startInChannel = 0) {
                this.channels[channel]!.set(source, startInChannel);
            }
        }
        Object.defineProperty(globalThis, 'AudioBuffer', {
            value: FakeAudioBuffer,
            configurable: true,
            writable: true,
        });
        try {
            buffers.set('buf-rev', makeToneBuffer(4800, 0.4));
            seedAudioTrack([
                ClipDummy.create({
                    id: 'r1',
                    name: 'Rev',
                    startBeat: 0,
                    endBeat: 1,
                    audioBufferId: 'buf-rev',
                }),
            ]);
            const revResult = await executeAppActionBatch(
                [{ type: 'reverseClip', payload: { clipId: 'r1', reversedBufferId: 'buf-rev-out' } }],
                { source: 'prompt', requireCompensation: true }
            );
            expect(revResult.status).toBe('committed');
            expect(trackStore.value?.tracks[0]?.clips[0]?.audioBufferId).toBe('buf-rev-out');
            await undo();
            expect(trackStore.value?.tracks[0]?.clips[0]?.audioBufferId).toBe('buf-rev');
        } finally {
            Object.defineProperty(globalThis, 'AudioBuffer', {
                value: originalAudioBuffer,
                configurable: true,
                writable: true,
            });
        }
    });

    it('steps over conflicted splitClip, glueClips, and reverseClip entries without overwriting diverged state', async () => {
        // splitClip step-over
        seedMidiTrack([ClipDummy.create({ id: 'sp-s', name: 'Split', type: 'midi', startBeat: 0, endBeat: 8 })], {
            'sp-s': SOURCE_CHORD,
        });
        const splitColorBefore = trackStore.value?.tracks[0]?.clips[0]?.color;
        await executeAppAction({ type: 'setClipColor', payload: { clipId: 'sp-s', color: '#22aa44' } });
        await executeAppAction({ type: 'splitClip', payload: { clipId: 'sp-s', beat: 4 } });
        mutateClip('sp-s', (clip) => {
            clip.name = 'Peer Split Edit';
        });
        const splitUndo = await undo();
        expect(splitUndo).toMatchObject({ headConsumed: false });
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(trackStore.value?.tracks[0]?.clips[0]?.name).toBe('Peer Split Edit');
        expect(trackStore.value?.tracks[0]?.clips[0]?.color).toBe(splitColorBefore);

        // glueClips step-over (clean setClipColor sits on an unaffected clip gl-peer)
        clearUndoHistory();
        seedMidiTrack(
            [
                ClipDummy.create({ id: 'gl-1', name: 'G1', type: 'midi', startBeat: 0, endBeat: 4 }),
                ClipDummy.create({ id: 'gl-2', name: 'G2', type: 'midi', startBeat: 4, endBeat: 8 }),
                ClipDummy.create({ id: 'gl-peer', name: 'Peer', type: 'midi', startBeat: 12, endBeat: 16 }),
            ],
            { 'gl-1': SOURCE_CHORD, 'gl-2': [], 'gl-peer': [] }
        );
        const glueColorBefore = trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'gl-peer')?.color;
        await executeAppAction({ type: 'setClipColor', payload: { clipId: 'gl-peer', color: '#aa4422' } });
        await executeAppAction({ type: 'glueClips', payload: { clipIds: ['gl-1', 'gl-2'] } });
        const gluedClipId = trackStore.value?.tracks[0]?.clips.find((c) => c.id !== 'gl-peer')?.id;
        if (!gluedClipId) {
            throw new Error('Expected glued clip');
        }
        mutateClip(gluedClipId, (clip) => {
            clip.name = 'Peer Glue Edit';
        });
        const glueUndo = await undo();
        expect(glueUndo).toMatchObject({ headConsumed: false });
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === gluedClipId)?.name).toBe('Peer Glue Edit');
        expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'gl-peer')?.color).toBe(glueColorBefore);

        // reverseClip step-over
        clearUndoHistory();
        const originalAudioBuffer = globalThis.AudioBuffer;
        class FakeAudioBuffer {
            readonly duration: number;
            readonly length: number;
            readonly numberOfChannels: number;
            readonly sampleRate: number;
            private readonly channels: Float32Array[];
            constructor(options: { numberOfChannels?: number; length: number; sampleRate: number }) {
                this.numberOfChannels = options.numberOfChannels ?? 1;
                this.length = options.length;
                this.sampleRate = options.sampleRate;
                this.duration = options.length / options.sampleRate;
                this.channels = Array.from({ length: this.numberOfChannels }, () => new Float32Array(options.length));
            }
            getChannelData(channel: number) {
                return this.channels[channel]!;
            }
            copyFromChannel(destination: Float32Array, channel: number, startInChannel = 0) {
                destination.set(this.channels[channel]!.subarray(startInChannel, startInChannel + destination.length));
            }
            copyToChannel(source: Float32Array, channel: number, startInChannel = 0) {
                this.channels[channel]!.set(source, startInChannel);
            }
        }
        Object.defineProperty(globalThis, 'AudioBuffer', {
            value: FakeAudioBuffer,
            configurable: true,
            writable: true,
        });
        try {
            buffers.set('buf-rev-so', makeToneBuffer(4800, 0.4));
            seedAudioTrack([
                ClipDummy.create({
                    id: 'rv-s',
                    color: '#111111',
                    name: 'Rev',
                    startBeat: 0,
                    endBeat: 1,
                    audioBufferId: 'buf-rev-so',
                }),
            ]);
            await executeAppAction({ type: 'setClipColor', payload: { clipId: 'rv-s', color: '#4422aa' } });
            await executeAppAction({
                type: 'reverseClip',
                payload: { clipId: 'rv-s', reversedBufferId: 'buf-rev-so-out' },
            });
            mutateClip('rv-s', (clip) => {
                clip.audioBufferId = 'buf-rev-peer';
            });
            const reverseUndo = await undo();
            expect(reverseUndo).toMatchObject({ headConsumed: false });
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(1);
            expect(trackStore.value?.tracks[0]?.clips[0]?.audioBufferId).toBe('buf-rev-peer');
            expect(trackStore.value?.tracks[0]?.clips[0]?.color).toBe('#111111');
        } finally {
            Object.defineProperty(globalThis, 'AudioBuffer', {
                value: originalAudioBuffer,
                configurable: true,
                writable: true,
            });
        }
    });

    it('refuses multi-action batches that edit a clip before normalizeClip or crossfadeClips', async () => {
        buffers.set('buf-norm-b', makeToneBuffer(16, 0.5));
        seedAudioTrack([
            ClipDummy.create({ id: 'nb1', audioBufferId: 'buf-norm-b', gain: 0.5, startBeat: 0, endBeat: 4 }),
            ClipDummy.create({ id: 'nb2', audioBufferId: 'buf-norm-b', gain: 1, startBeat: 4, endBeat: 8 }),
        ]);

        const normBatch = await executeAppActionBatch(
            [
                { type: 'setClipGain', payload: { clipId: 'nb1', gain: 1.25 } },
                { type: 'normalizeClip', payload: { clipId: 'nb1' } },
            ],
            { source: 'prompt', requireCompensation: true }
        );
        expect(normBatch.status).toBe('rejected');
        expect(normBatch).toMatchObject({
            reason: 'Action conflicts with current project state: normalizeClip: Normalize clip must not follow an earlier edit of its clip in the same batch',
        });
        expect(trackStore.value?.tracks[0]?.clips[0]?.gain).toBe(0.5);

        const xfBatch = await executeAppActionBatch(
            [
                { type: 'setClipFade', payload: { clipId: 'nb1', fadeInBeats: 0, fadeOutBeats: 0.5 } },
                { type: 'crossfadeClips', payload: { clipAId: 'nb1', clipBId: 'nb2', durationBeats: 1 } },
            ],
            { source: 'prompt', requireCompensation: true }
        );
        expect(xfBatch.status).toBe('rejected');
        expect(xfBatch).toMatchObject({
            reason: 'Action conflicts with current project state: crossfadeClips: Crossfade clips must not follow an earlier edit of either clip or the tempo map in the same batch',
        });
        expect(trackStore.value?.tracks[0]?.clips[0]?.fadeOutBeats).toBe(0);
    });

    it('commits a valid [addNotes, guardedArpeggiate] atomic batch and undoes/redoes cleanly', async () => {
        seedMidiTrack([ClipDummy.create({ id: 'ab1', name: 'Chord Clip', type: 'midi', startBeat: 0, endBeat: 4 })], {
            ab1: [],
        });

        const materializedChord: MidiClipNoteSnapshot[] = [
            { id: 'n-c', pitch: 60, startBeat: 0, duration: 2, velocity: 100, probability: 100 },
            { id: 'n-e', pitch: 64, startBeat: 0, duration: 2, velocity: 90, probability: 100 },
        ];
        const arpAction = buildGuardedArpeggiate('ab1', materializedChord);
        const batchResult = await executeAppActionBatch(
            [{ type: 'addNotes', payload: { clipId: 'ab1', notes: materializedChord } }, arpAction],
            { source: 'prompt', requireCompensation: true }
        );
        expect(batchResult.status).toBe('committed');
        expect((midiStore.value?.notesByClipId.ab1 ?? []).length).toBeGreaterThan(materializedChord.length);

        await undo();
        expect(midiStore.value?.notesByClipId.ab1 ?? []).toEqual(materializedChord);

        await undo();
        expect(midiStore.value?.notesByClipId.ab1 ?? []).toEqual([]);

        await redo();
        expect(midiStore.value?.notesByClipId.ab1 ?? []).toEqual(materializedChord);

        await redo();
        expect((midiStore.value?.notesByClipId.ab1 ?? []).length).toBeGreaterThan(materializedChord.length);
    });

    it('refuses stale quantizeTransients inside an atomic compensated batch with its domain reason', async () => {
        buffers.set('buf-qt-b', makeToneBuffer(4800, 0.5));
        seedAudioTrack([ClipDummy.create({ id: 'qb1', audioBufferId: 'buf-qt-b', startBeat: 0, endBeat: 4 })]);

        const refused = await executeAppActionBatch(
            [
                {
                    type: 'quantizeTransients',
                    payload: {
                        clipId: 'qb1',
                        gridSize: 0.25,
                        strength: 100,
                        plan: {
                            source: { audioBufferId: 'buf-qt-b', sampleRate: 48_000, length: 4800 },
                            clock: { tempo: 120, changes: [] },
                            expected: {
                                trackId: 'track-1',
                                clips: [],
                                clipOrder: [],
                                clipSatellites: [],
                                clipAutomationLanes: [],
                            },
                            replacement: {
                                trackId: 'track-1',
                                clips: [],
                                clipOrder: [],
                                clipSatellites: [],
                                clipAutomationLanes: [],
                            },
                            moves: [],
                            skipped: [],
                        },
                    },
                },
            ],
            { source: 'prompt', requireCompensation: true }
        );
        expect(refused.status).toBe('rejected');
        expect(refused).toMatchObject({
            reason: 'Action conflicts with current project state: quantizeTransients: The transient quantize this command recorded no longer matches the project',
        });
    });

    it('refuses MIDI splitClip execute with conflict when a source-clip automation lane diverges after describe', () => {
        seedMidiTrack([ClipDummy.create({ id: 'sp-auto', name: 'Keys', type: 'midi', startBeat: 0, endBeat: 8 })], {
            'sp-auto': SOURCE_CHORD,
        });
        const initialLane = {
            id: 'lane-src',
            trackId: 'track-1',
            clipId: 'sp-auto',
            parameterId: 'gain',
            parameterName: 'Gain',
            points: [
                { id: 'pt-1', beat: 2, value: 0.25, curve: 'linear' as const, tension: 0 },
                { id: 'pt-2', beat: 6, value: 0.75, curve: 'linear' as const, tension: 0 },
            ],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        };
        automationStore.set({ lanes: [structuredClone(initialLane)] });
        flushAutomergeStorageWrites();

        const action: Extract<AppAction, { type: 'splitClip' }> = {
            type: 'splitClip',
            payload: { clipId: 'sp-auto', beat: 4 },
        };
        handleSplitClip.describe(action);

        const divergedLane = {
            ...structuredClone(initialLane),
            points: [
                { id: 'pt-1', beat: 2, value: 0.25, curve: 'linear' as const, tension: 0 },
                { id: 'pt-2', beat: 6, value: 0.95, curve: 'linear' as const, tension: 0 },
            ],
        };
        automationStore.set({ lanes: [structuredClone(divergedLane)] });
        flushAutomergeStorageWrites();

        const tracksBefore = structuredClone(trackStore.value?.tracks);
        const result = handleSplitClip.execute(action);

        expect(result).toEqual({ status: 'conflict' });
        expect(trackStore.value?.tracks).toEqual(tracksBefore);
        expect(automationStore.value?.lanes).toEqual([divergedLane]);
    });

    it('treats a zero-duration crossfade on touching zero-fade clips as a clean no-write', async () => {
        seedAudioTrack([
            ClipDummy.create({
                id: 'cf-z1',
                startBeat: 0,
                endBeat: 4,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                fadeOutStartGain: 1,
                fadeOutEndGain: 0.25,
            }),
            ClipDummy.create({ id: 'cf-z2', startBeat: 4, endBeat: 8, fadeInBeats: 0, fadeOutBeats: 0 }),
        ]);
        const clipsBefore = structuredClone(trackStore.value?.tracks[0]?.clips);

        await expect(
            executeAppAction({
                type: 'crossfadeClips',
                payload: { clipAId: 'cf-z1', clipBId: 'cf-z2', durationBeats: 0 },
            })
        ).resolves.toBeUndefined();
        expect(trackStore.value?.tracks[0]?.clips).toEqual(clipsBefore);
        expect(undoStore.value?.past).toHaveLength(0);
    });
});
