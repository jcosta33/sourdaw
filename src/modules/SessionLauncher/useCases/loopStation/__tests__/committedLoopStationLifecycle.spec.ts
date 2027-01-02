import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';
import { readCommittedLoopStation, type CommittedLoopSlot } from '#/utils/loopStationProjectData';

import { handleEditLoopStationSlot } from '../../../handlers/sessionLauncher/handleEditLoopStationSlot';
import { committedLoopStationStore } from '../../../stores/committedLoopStationStore';
import { loopStationProjectRevisionStore } from '../../../stores/loopStationProjectRevisionStore';
import { loopStationStore, type LoopSlot } from '../../../stores/loopStationStore';
import { loopStationTakePublications } from '../../../stores/loopStationTakePublications';
import { getLoopStationTracks } from '../../getLoopStationTracks';
import { createEmptyLoopSlot } from '../createEmptyLoopSlot';
import { loopSlotAudio, type LoopSlotPlayback } from '../loopSlotAudio';
import { projectCommittedLoopSlots } from '../projectCommittedLoopSlots';
import { readCommittedTrackLoopSlots } from '../readCommittedTrackLoopSlots';
import { resetLoopStationForProject } from '../resetLoopStationForProject';
import { restoreCommittedLoopStationSnapshot } from '../restoreCommittedLoopStationSnapshot';
import { stageTrackLoopRemoval } from '../stageTrackLoopRemoval';
import { stageTrackLoopRestore } from '../stageTrackLoopRestore';
import { stopLoopsForRemovedTrack } from '../stopLoopsForRemovedTrack';
import { triggerSlot } from '../triggerSlot';

const project = vi.hoisted(() => ({ root: 'root-a', trackIds: ['track-a', 'track-b'] }));
vi.mock('#/modules/Arrangement/useCases', () => ({
    getAllTracks: () => project.trackIds.map((id) => ({ id, kind: 'audio' })),
    projectTrackToLiveStrip: vi.fn(),
}));
const audio = vi.hoisted(() => {
    const buffers = new Map<string, AudioBuffer>();
    return {
        buffers,
        getCachedAudioBuffer: vi.fn(({ bufferId }: { bufferId: string }) => buffers.get(bufferId) ?? null),
        getTrackStrip: vi.fn(() => ({})),
        openCachedAudioBufferHold: vi.fn(() => ({ retain: vi.fn(), release: vi.fn() })),
        playLoopStationBuffer: vi.fn(),
    };
});
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: audio.getCachedAudioBuffer,
    getTrackStrip: audio.getTrackStrip,
    openCachedAudioBufferHold: audio.openCachedAudioBufferHold,
    playLoopStationBuffer: audio.playLoopStationBuffer,
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    DOC_PREFIX_ROOT: 'root',
    captureProjectRootIdentity: () => project.root,
}));

type Edit = Extract<AppAction, { type: 'editLoopStationSlot' }>;

function take(id: string, trackId: string, row: number): CommittedLoopSlot {
    const audioBufferId = `pcm-${id}`;
    return {
        id,
        trackId,
        row,
        column: row + 1,
        lengthBeats: 4,
        audioBufferId,
        layers: [{ id: audioBufferId, layerIndex: 0, recordedAt: '2026-12-10T12:00:00.000Z' }],
        volume: 0.75,
        quantize: false,
    };
}

function pad(slot: Pick<LoopSlot, 'id' | 'trackId' | 'row' | 'column'>) {
    const { id, trackId, row, column } = slot;
    return { id, trackId, row, column };
}

function setPads(...slots: LoopSlot[]): void {
    loopStationStore.set({
        slots,
        armed: false,
        activeScene: 0,
        sceneCount: 8,
        fixedLoopLengthBars: 0,
        syncToTransport: true,
    });
}

function stopped(slot: CommittedLoopSlot): LoopSlot {
    return { ...slot, state: 'stopped', loopCount: 0 };
}

function audioBuffer(): AudioBuffer {
    const data = new Float32Array(4);
    return {
        length: 4,
        sampleRate: 48_000,
        duration: 4 / 48_000,
        numberOfChannels: 1,
        getChannelData: () => data,
        copyFromChannel: (destination, _channelNumber, startInChannel = 0) => {
            destination.set(data.subarray(startInChannel, startInChannel + destination.length));
        },
        copyToChannel: (source, _channelNumber, startInChannel = 0) => {
            data.set(source, startInChannel);
        },
    };
}

function activeVoice(slot: CommittedLoopSlot) {
    const playing = {
        startFrame: 1024,
        sampleRate: 48000,
        ready: Promise.resolve(),
        isSounding: vi.fn(() => true),
        replaceBuffer: vi.fn(),
        prepareBufferReplacement: vi.fn(),
        openOverdubPreview: vi.fn(),
        stop: vi.fn(),
    } satisfies NonNullable<LoopSlotPlayback['playing']>;
    const cacheHold = { retain: vi.fn(), release: vi.fn() };
    const owner: LoopSlotPlayback = { kind: 'loop', bufferId: slot.audioBufferId, playing, cacheHold };
    loopSlotAudio.set(slot.id, owner);
    return { owner, playing, cacheHold };
}

function history(action: Edit) {
    return { actions: [action], actionIndex: 0, replaysRecordedHistory: true };
}

async function written(action: Edit, context?: ReturnType<typeof history>) {
    const result = await handleEditLoopStationSlot.execute(action, context);
    if (result?.status !== 'written' || !result.afterCommit) {
        throw new Error('Expected the slot edit to stage an after-commit effect');
    }
    return result.afterCommit;
}

function inverse(action: Edit): Edit {
    const { inverseAction } = handleEditLoopStationSlot.describe(action);
    if (inverseAction?.type !== 'editLoopStationSlot') {
        throw new Error('Expected an inverse loop edit');
    }
    return inverseAction;
}

describe('committed Loop Station ownership lifecycle', () => {
    beforeEach(() => {
        project.root = 'root-a';
        project.trackIds = ['track-a', 'track-b'];
        resetLoopStationForProject();
        committedLoopStationStore.set({ slots: [] });
        loopStationProjectRevisionStore.set(0);
    });

    afterEach(resetLoopStationForProject);

    it('removes an audio track’s committed loops and restores the exact pads stopped from its history carry', () => {
        const first = take('first', 'track-a', 0);
        const second = take('second', 'track-a', 1);
        const other = take('other', 'track-b', 0);
        const capturePad = createEmptyLoopSlot({ id: 'pending', trackId: 'track-a', row: 2, column: 0 });
        setPads(
            { ...first, state: 'playing', loopCount: 4 },
            stopped(second),
            { ...capturePad, state: 'recording' },
            stopped(other)
        );
        committedLoopStationStore.set({ slots: [first, second, other] });
        const { playing, cacheHold } = activeVoice(first);
        const capture = { kind: 'capture' as const, dispose: vi.fn(), finish: vi.fn() };
        loopSlotAudio.set(capturePad.id, capture);
        const carried = readCommittedTrackLoopSlots('track-a');

        const finalizeRemoval = stageTrackLoopRemoval('track-a', false);
        finalizeRemoval();
        expect(committedLoopStationStore.value?.slots).toEqual([other]);
        expect(loopStationStore.value?.slots).toHaveLength(4);
        expect(playing.stop).not.toHaveBeenCalled();
        project.trackIds = ['track-b'];
        finalizeRemoval();
        expect(loopStationStore.value?.slots).toEqual([capturePad, stopped(other)]);
        expect(playing.stop).toHaveBeenCalledExactlyOnceWith();
        expect(cacheHold.release).toHaveBeenCalledExactlyOnceWith();
        expect(capture.dispose).toHaveBeenCalledExactlyOnceWith();

        project.trackIds = ['track-a', 'track-b'];
        const finalizeRestore = stageTrackLoopRestore(carried);
        expect(committedLoopStationStore.value?.slots).toEqual([other, first, second]);
        const liveBeforeRepeat = committedLoopStationStore.value;
        const finalizeRepeatedRestore = stageTrackLoopRestore(carried);
        expect(committedLoopStationStore.value).toBe(liveBeforeRepeat);
        expect(loopStationStore.value?.slots).toEqual([capturePad, stopped(other)]);
        finalizeRepeatedRestore();
        finalizeRestore();
        expect(loopStationStore.value?.slots).toEqual([stopped(other), stopped(first), stopped(second), capturePad]);
        expect([...loopSlotAudio.keys()]).toEqual([]);
    });

    it('retains committed loops for a shared track id while still stopping its live loops', () => {
        const first = take('first', 'track-a', 0);
        const runtimeOnly = take('runtime-only', 'track-a', 1);
        const other = take('other', 'track-b', 0);
        setPads(
            { ...first, state: 'playing', loopCount: 4, overdubHistory: 'undo' },
            { ...runtimeOnly, state: 'playing', loopCount: 2 },
            stopped(other)
        );
        committedLoopStationStore.set({ slots: [first, other] });
        const { playing, cacheHold } = activeVoice(first);
        const runtimeVoice = activeVoice(runtimeOnly);

        const finalizeRemoval = stageTrackLoopRemoval('track-a', true);
        expect(committedLoopStationStore.value?.slots).toEqual([first, other]);
        project.trackIds = ['track-b'];
        finalizeRemoval();

        expect(committedLoopStationStore.value?.slots).toEqual([first, other]);
        expect(loopStationStore.value?.slots).toEqual([stopped(first), stopped(other)]);
        expect(playing.stop).toHaveBeenCalledExactlyOnceWith();
        expect(cacheHold.release).toHaveBeenCalledExactlyOnceWith();
        expect(runtimeVoice.playing.stop).toHaveBeenCalledExactlyOnceWith();
        expect(runtimeVoice.cacheHold.release).toHaveBeenCalledExactlyOnceWith();
    });

    it('keeps a shared tracked loop playable when its surviving arrangement becomes active', () => {
        const first = take('first', 'track-a', 0);
        const other = take('other', 'track-b', 0);
        setPads({ ...first, state: 'playing', loopCount: 4, overdubHistory: 'undo' }, stopped(other));
        committedLoopStationStore.set({ slots: [first, other] });
        const { playing, cacheHold } = activeVoice(first);
        const buffer = audioBuffer();
        audio.buffers.set(first.audioBufferId, buffer);
        audio.getCachedAudioBuffer.mockClear();
        audio.playLoopStationBuffer.mockClear();
        project.trackIds = ['track-b'];

        const finalizeRemoval = stageTrackLoopRemoval('track-a', true);
        finalizeRemoval();
        stopLoopsForRemovedTrack({ trackId: 'track-a' });

        expect(loopStationStore.value?.slots).toEqual([stopped(first), stopped(other)]);
        expect(committedLoopStationStore.value?.slots).toEqual([first, other]);
        expect(playing.stop).toHaveBeenCalledExactlyOnceWith();
        expect(cacheHold.release).toHaveBeenCalledExactlyOnceWith();

        project.trackIds = ['track-a', 'track-b'];
        audio.playLoopStationBuffer.mockReturnValueOnce({ ready: Promise.resolve(), stop: vi.fn() });
        triggerSlot('first');

        expect(audio.getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: first.audioBufferId });
        expect(audio.playLoopStationBuffer).toHaveBeenCalledExactlyOnceWith({
            trackId: 'track-a',
            buffer,
            volume: first.volume,
        });
        expect(loopStationStore.value?.slots).toEqual([{ ...first, state: 'playing', loopCount: 0 }, stopped(other)]);
        expect(committedLoopStationStore.value?.slots).toEqual([first, other]);
    });

    it('restores a retained shared loop once without duplicating its committed or live pad', () => {
        const first = take('first', 'track-a', 0);
        const other = take('other', 'track-b', 0);
        setPads({ ...first, state: 'playing', loopCount: 4 }, stopped(other));
        committedLoopStationStore.set({ slots: [first, other] });
        activeVoice(first);
        const carried = readCommittedTrackLoopSlots('track-a');

        const finalizeRemoval = stageTrackLoopRemoval('track-a', true);
        project.trackIds = ['track-b'];
        finalizeRemoval();
        expect(loopStationStore.value?.slots).toEqual([stopped(first), stopped(other)]);

        project.trackIds = ['track-a', 'track-b'];
        const finalizeRestore = stageTrackLoopRestore(carried);
        finalizeRestore();

        expect(committedLoopStationStore.value?.slots).toEqual([first, other]);
        expect(loopStationStore.value?.slots).toEqual([stopped(first), stopped(other)]);
    });

    it('keeps an identical live pad and retires only content removed or replaced by the same root', () => {
        const retained = take('retain', 'track-a', 0);
        const replaced = take('replace', 'track-a', 1);
        const cleared = take('clear', 'track-a', 2);
        const empty = createEmptyLoopSlot({ id: 'empty', trackId: 'track-a', row: 3, column: 0 });
        const replacement = take('different-pad', 'track-a', 1);
        const stillPlaying: LoopSlot = { ...retained, state: 'playing', loopCount: 9 };
        setPads(stillPlaying, stopped(replaced), stopped(cleared), empty);
        const live = activeVoice(retained);
        const retired = activeVoice(replaced);
        const removed = activeVoice(cleared);
        committedLoopStationStore.set({ slots: [retained, replacement] });

        projectCommittedLoopSlots();

        const clearedShell = {
            ...createEmptyLoopSlot(pad(cleared)),
            volume: cleared.volume,
            quantize: cleared.quantize,
        };
        expect(loopStationStore.value?.slots).toEqual([stillPlaying, stopped(replacement), clearedShell, empty]);
        expect(loopSlotAudio.get(retained.id)).toBe(live.owner);
        expect(live.playing.stop).not.toHaveBeenCalled();
        expect(retired.playing.stop).toHaveBeenCalledExactlyOnceWith();
        expect(retired.cacheHold.release).toHaveBeenCalledExactlyOnceWith();
        expect(removed.playing.stop).toHaveBeenCalledExactlyOnceWith();
        expect(removed.cacheHold.release).toHaveBeenCalledExactlyOnceWith();
    });

    it('ignores both old track effects after the incoming root projects its own committed pad', () => {
        const outgoing = take('outgoing', 'track-a', 0);
        committedLoopStationStore.set({ slots: [outgoing] });
        setPads(stopped(outgoing));
        const oldVoice = activeVoice(outgoing);
        const pendingRemoval = stageTrackLoopRemoval('track-a', false);
        const pendingRestore = stageTrackLoopRestore([outgoing]);
        const incoming = take('incoming', 'track-a', 2);

        project.root = 'root-b';
        restoreCommittedLoopStationSnapshot({ slots: [incoming] });
        const playingIncoming: LoopSlot = { ...incoming, state: 'playing', loopCount: 2 };
        setPads(playingIncoming);
        const newVoice = activeVoice(incoming);
        project.trackIds = ['track-b'];
        pendingRemoval();
        pendingRestore();

        expect(oldVoice.playing.stop).toHaveBeenCalledExactlyOnceWith();
        expect(oldVoice.cacheHold.release).toHaveBeenCalledExactlyOnceWith();
        expect(committedLoopStationStore.value?.slots).toEqual([incoming]);
        expect(loopStationStore.value?.slots).toEqual([playingIncoming]);
        expect(loopSlotAudio.get(incoming.id)).toBe(newVoice.owner);
        expect(newVoice.playing.stop).not.toHaveBeenCalled();
    });

    it('rejects retired history that collides with an occupied pad or borrows a live layer', () => {
        const first = take('first', 'track-a', 0);
        committedLoopStationStore.set({ slots: [first] });
        setPads(stopped(first));
        const { playing } = activeVoice(first);
        const sameCell = take('different-pad', 'track-a', 0);
        const reusedLayer = {
            ...take('elsewhere', 'track-b', 0),
            audioBufferId: first.audioBufferId,
            layers: first.layers,
        };

        expect(() => stageTrackLoopRestore([sameCell])).toThrow(
            'These restored loops conflict with live project slots'
        );
        expect(() => stageTrackLoopRestore([{ ...first, volume: 0.5 }])).toThrow(
            'These restored loops conflict with live project slots'
        );
        expect(() => stageTrackLoopRestore([reusedLayer])).toThrow(
            'These restored loops conflict with live project slots'
        );
        expect(() => restoreCommittedLoopStationSnapshot({ slots: [{ ...first, audioBufferId: 'unbound' }] })).toThrow(
            'Invalid committed Loop Station project data'
        );
        expect(committedLoopStationStore.value?.slots).toEqual([first]);
        expect(loopStationStore.value?.slots).toEqual([stopped(first)]);
        expect(playing.stop).not.toHaveBeenCalled();
    });

    it('replays the create/remove history pair and refuses removal outside recorded history', async () => {
        const content = take('created', 'track-a', 0);
        const create: Edit = { type: 'editLoopStationSlot', payload: { kind: 'create', pad: pad(content) } };
        const remove = inverse(create);
        const publishCreate = await written(create);
        await publishCreate();
        const empty = createEmptyLoopSlot(pad(content));

        expect(loopStationStore.value?.slots).toEqual([empty]);
        expect(inverse(remove)).toEqual(create);
        expect(await handleEditLoopStationSlot.execute(remove)).toEqual({
            status: 'conflict',
            reason: 'This loop slot edit belongs to project history.',
        });
        const publishRemove = await written(remove, history(remove));
        await publishRemove();
        expect(loopStationStore.value?.slots).toEqual([]);
        expect(handleEditLoopStationSlot.describe(remove)).toEqual({ label: 'Remove loop slot' });

        const publishRedo = await written(create, history(create));
        await publishRedo();
        expect(loopStationStore.value?.slots).toEqual([empty]);
        expect(committedLoopStationStore.value?.slots).toEqual([]);
    });

    it('takes a non-audio column away with its cleared loop and gives it back when the Clear is undone', async () => {
        const content = take('pad', 'track-a', 0);
        setPads(stopped(content));
        committedLoopStationStore.set({ slots: [content] });
        const tracks = [
            { id: 'track-a', kind: 'midi' },
            { id: 'track-b', kind: 'audio' },
        ];
        const columns = () =>
            getLoopStationTracks(tracks, loopStationStore.value?.slots ?? []).map((track) => track.id);
        const clear: Edit = {
            type: 'editLoopStationSlot',
            payload: { kind: 'clear', slotId: content.id, expectedBufferId: content.audioBufferId },
        };
        const restore = inverse(clear);
        expect(columns()).toEqual(['track-b', 'track-a']);

        const publishClear = await written(clear);
        await publishClear();
        expect(columns()).toEqual(['track-b']);

        const publishRestore = await written(restore, history(restore));
        await publishRestore();
        expect(columns()).toEqual(['track-b', 'track-a']);
    });

    it('refuses a stale Clear and an inverse with a mismatched pad owner, then refuses late publication into a new root', async () => {
        const content = take('pad', 'track-a', 0);
        setPads(stopped(content));
        committedLoopStationStore.set({ slots: [content] });
        const clear: Edit = {
            type: 'editLoopStationSlot',
            payload: { kind: 'clear', slotId: content.id, expectedBufferId: content.audioBufferId },
        };
        const stale: Edit = {
            type: 'editLoopStationSlot',
            payload: { kind: 'clear', slotId: content.id, expectedBufferId: 'retired-pcm' },
        };
        expect(await handleEditLoopStationSlot.execute(stale)).toEqual({
            status: 'conflict',
            reason: 'The loop slot or its committed audio changed.',
        });
        const restore = inverse(clear);
        const publishClear = await written(clear);
        await publishClear();
        const wrongOwner: Edit = {
            type: 'editLoopStationSlot',
            payload: { kind: 'restore', pad: pad(content), committed: { ...content, trackId: 'track-b' } },
        };
        expect(await handleEditLoopStationSlot.execute(wrongOwner, history(wrongOwner))).toEqual({
            status: 'conflict',
            reason: 'The saved loop does not belong to this slot.',
        });
        expect(handleEditLoopStationSlot.describe(clear)).toEqual({ label: 'Clear loop slot' });
        expect(inverse(restore)).toEqual(clear);
        const publishRestore = await written(restore, history(restore));

        project.root = 'root-b';
        const incoming = take('incoming', 'track-a', 1);
        restoreCommittedLoopStationSnapshot({ slots: [incoming] });
        await publishRestore();
        expect(loopStationStore.value?.slots).toEqual([stopped(incoming)]);
        expect(committedLoopStationStore.value?.slots).toEqual([incoming]);
        expect(loopStationProjectRevisionStore.value).toBe(1);
    });

    it('projects committed content stopped when its admitted take loses runtime ownership before publication', async () => {
        const content = take('pad', 'track-a', 0);
        setPads({ ...createEmptyLoopSlot(pad(content)), state: 'finishing' });
        const isCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
        const install = vi.fn();
        const action: Edit = {
            type: 'editLoopStationSlot',
            payload: { kind: 'completeTake', slotId: content.id, token: 'take' },
        };

        expect(await handleEditLoopStationSlot.execute(action)).toEqual({ status: 'no-write' });
        expect(handleEditLoopStationSlot.describe(action)).toEqual({ label: 'Commit loop take' });
        loopStationTakePublications.set('take', { slot: content, isCurrent, install });
        try {
            const publish = await written(action);
            expect(loopStationStore.value?.slots[0]?.state).toBe('finishing');
            await publish();
            expect(install).not.toHaveBeenCalled();
            expect(committedLoopStationStore.value?.slots).toEqual([content]);
            expect(loopStationStore.value?.slots).toEqual([stopped(content)]);
            expect(loopStationProjectRevisionStore.value).toBe(1);
        } finally {
            loopStationTakePublications.delete('take');
        }
    });

    it('hydrates an older saved loop with retired fields and plays its cached buffer using slot.volume', () => {
        const legacySlot = {
            id: 'legacy-slot',
            trackId: 'track-a',
            row: 0,
            column: 0,
            lengthBeats: 4,
            audioBufferId: 'pcm-legacy',
            layers: [
                {
                    id: 'pcm-legacy',
                    layerIndex: 0,
                    recordedAt: '2026-12-10T12:00:00.000Z',
                    muted: true,
                    volume: 0.25,
                },
            ],
            volume: 0.75,
            quantize: false,
            fadeBeats: 0.125,
        };
        const buffer = audioBuffer();
        audio.buffers.set('pcm-legacy', buffer);
        audio.playLoopStationBuffer.mockClear();
        audio.playLoopStationBuffer.mockReturnValueOnce({ ready: Promise.resolve(), stop: vi.fn() });

        const hydrated = readCommittedLoopStation({ slots: [legacySlot] });
        committedLoopStationStore.set(hydrated);
        setPads();
        projectCommittedLoopSlots();

        const projectedSlot = loopStationStore.value?.slots.find((candidate) => candidate.id === 'legacy-slot');
        expect(projectedSlot).toBeDefined();
        expect('fadeBeats' in projectedSlot!).toBe(false);
        expect(projectedSlot!.layers).toHaveLength(1);
        expect('muted' in projectedSlot!.layers[0]!).toBe(false);
        expect('volume' in projectedSlot!.layers[0]!).toBe(false);

        triggerSlot('legacy-slot');

        expect(audio.playLoopStationBuffer).toHaveBeenCalledExactlyOnceWith({
            trackId: 'track-a',
            buffer,
            volume: 0.75,
        });
    });

    it('reconciles a legacy restore action without retired fields and increments the revision store', async () => {
        const empty = createEmptyLoopSlot({ id: 'legacy-restore', trackId: 'track-a', row: 0, column: 0 });
        setPads(empty);
        const legacyCommitted = {
            id: 'legacy-restore',
            trackId: 'track-a',
            row: 0,
            column: 0,
            lengthBeats: 4,
            audioBufferId: 'pcm-legacy-restore',
            layers: [
                {
                    id: 'pcm-legacy-restore',
                    layerIndex: 0,
                    recordedAt: '2026-12-10T12:00:00.000Z',
                    muted: true,
                    volume: 0.25,
                },
            ],
            volume: 0.8,
            quantize: false,
            fadeBeats: 0.125,
        };
        const restore: Edit = {
            type: 'editLoopStationSlot',
            payload: {
                kind: 'restore',
                pad: pad(empty),
                committed: legacyCommitted as unknown as CommittedLoopSlot,
            },
        };

        const publishRestore = await written(restore, history(restore));
        await publishRestore();

        const committedSlot = committedLoopStationStore.value?.slots.find((slot) => slot.id === 'legacy-restore');
        const projectedSlot = loopStationStore.value?.slots.find((slot) => slot.id === 'legacy-restore');
        expect(committedSlot).toBeDefined();
        expect('fadeBeats' in committedSlot!).toBe(false);
        expect('muted' in committedSlot!.layers[0]!).toBe(false);
        expect('volume' in committedSlot!.layers[0]!).toBe(false);
        expect(projectedSlot).toBeDefined();
        expect('fadeBeats' in projectedSlot!).toBe(false);
        expect('muted' in projectedSlot!.layers[0]!).toBe(false);
        expect('volume' in projectedSlot!.layers[0]!).toBe(false);
        expect(projectedSlot?.state).toBe('stopped');
        expect(projectedSlot?.volume).toBe(0.8);
        expect(loopStationProjectRevisionStore.value).toBe(1);
    });
});
