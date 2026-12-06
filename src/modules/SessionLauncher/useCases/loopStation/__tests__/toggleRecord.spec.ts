import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

import { loopStationStore, type LoopSlot } from '../../../stores/loopStationStore';
import { beginLoopStationFirstPass } from '../beginLoopStationFirstPass';
import { clearSlot } from '../clearSlot';
import { resetLoopStationForProject } from '../resetLoopStationForProject';
import { stopAllSlots } from '../stopAllSlots';
import { stopSlot } from '../stopSlot';
import { toggleRecord } from '../toggleRecord';
import { triggerSlot } from '../triggerSlot';

const audio = vi.hoisted(() => ({
    buffers: new Map<string, AudioBuffer>(),
    cacheAudioBuffer: vi.fn(),
    getAudioContext: vi.fn(),
    getCompensationDelay: vi.fn(() => 0.003),
    getTrackStrip: vi.fn(() => ({})),
    openCachedAudioBufferHold: vi.fn(),
    playLoopStationBuffer: vi.fn(),
}));
const notifyUser = vi.hoisted(() => vi.fn());
vi.mock('#/modules/AudioEngine/useCases', () => ({
    cacheAudioBuffer: audio.cacheAudioBuffer,
    getAudioContext: audio.getAudioContext,
    getCachedAudioBuffer: ({ bufferId }: { bufferId: string }) => audio.buffers.get(bufferId) ?? null,
    getCompensationDelay: audio.getCompensationDelay,
    getTrackStrip: audio.getTrackStrip,
    openCachedAudioBufferHold: audio.openCachedAudioBufferHold,
    playLoopStationBuffer: audio.playLoopStationBuffer,
    startLoopStationCapture: vi.fn(),
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    getAllTracks: () => [{ id: 'track-a', kind: 'audio', armed: true, inputId: 'chosen-input' }],
    projectTrackToLiveStrip: vi.fn(),
}));
vi.mock('#/modules/Command/useCases', () => ({ pushUndoEntry: vi.fn() }));
vi.mock('#/modules/CrdtDocument/useCases', () => ({ captureProjectRootIdentity: () => 'project-root' }));
vi.mock('#/modules/Transport/stores', () => ({
    DEFAULT_TEMPO_BPM: 120,
    tempoMapStore: { value: null },
    transportStore: { value: null },
}));
vi.mock('#/modules/Transport/useCases', () => ({
    beatAtSecondsFromAnchor: (_changes: unknown, anchor: number, seconds: number) => anchor + 2 * seconds,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser }));

function createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
        length,
        sampleRate,
        duration: length / sampleRate,
        numberOfChannels: channels,
        getChannelData: (channel: number) => data[channel]!,
    } as AudioBuffer;
}

const SAMPLE_RATE = 1_000;
const FIRST_FRAME = { sampleZeroContextFrame: 23_040, sampleRate: SAMPLE_RATE };

type Result =
    | (typeof FIRST_FRAME & { kind: 'completed'; buffer: AudioBuffer; inputLatencySeconds: number })
    | { kind: 'failed'; reason: string };

function capture() {
    const firstFrame = Promise.withResolvers<typeof FIRST_FRAME>();
    const terminal = Promise.withResolvers<Result>();
    const handle = { firstFrame: firstFrame.promise, terminal: terminal.promise, stop: vi.fn(), dispose: vi.fn() };
    const complete = (buffer = createBuffer(2, 40, SAMPLE_RATE)) => {
        terminal.resolve({ ...FIRST_FRAME, kind: 'completed', buffer, inputLatencySeconds: 0.002 });
    };
    return { firstFrame, terminal, handle, complete };
}

function slot(id: string, overrides: Partial<LoopSlot> = {}): LoopSlot {
    return {
        id,
        trackId: 'track-a',
        row: 0,
        column: 0,
        state: 'empty',
        lengthBeats: 0,
        layers: [],
        loopCount: 0,
        volume: 1,
        quantize: true,
        fadeBeats: 0.125,
        ...overrides,
    };
}

function readSlot(slotId: string): LoopSlot | undefined {
    return loopStationStore.value?.slots.find(({ id }) => id === slotId);
}

const playback = () => ({ startFrame: 24_000, sampleRate: SAMPLE_RATE, ready: Promise.resolve(), stop: vi.fn() });

describe('Loop Station first-pass Record', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        audio.buffers.clear();
        audio.getAudioContext.mockReturnValue({
            sampleRate: SAMPLE_RATE,
            baseLatency: 0.002,
            outputLatency: 0.001,
            createBuffer,
        });
        audio.cacheAudioBuffer.mockImplementation(({ bufferId, buffer }: { bufferId: string; buffer: AudioBuffer }) => {
            audio.buffers.set(bufferId, buffer);
            return bufferId;
        });
        audio.openCachedAudioBufferHold.mockImplementation(() => ({ retain: vi.fn(), release: vi.fn() }));
        audio.playLoopStationBuffer.mockImplementation(playback);
        loopStationStore.set({
            slots: [slot('slot-a'), slot('slot-b')],
            sceneCount: 8,
            activeScene: 0,
            armed: true,
            syncToTransport: false,
            fixedLoopLength: 0,
        });
    });

    afterEach(resetLoopStationForProject);

    it('waits for the first worklet frame, caches compensated real PCM, and replays the same held buffer', async () => {
        const input = capture();
        const startCapture = vi.fn(() => input.handle);
        injectDependencies(beginLoopStationFirstPass, { startCapture });
        const source = createBuffer(2, 40, SAMPLE_RATE);
        source.getChannelData(0)[16] = 0.8;
        source.getChannelData(1)[19] = -0.6;

        toggleRecord('slot-a');
        expect(startCapture).toHaveBeenCalledExactlyOnceWith({
            slotId: 'slot-a',
            trackId: 'track-a',
            inputId: 'chosen-input',
        });
        expect(readSlot('slot-a')).toMatchObject({ state: 'waiting', layers: [] });
        expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
        input.firstFrame.resolve(FIRST_FRAME);
        await input.handle.firstFrame;
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('recording'));

        toggleRecord('slot-a');
        toggleRecord('slot-a');
        expect(input.handle.stop).toHaveBeenCalledTimes(1);
        expect(readSlot('slot-a')).toMatchObject({ state: 'finishing', layers: [] });
        expect(audio.playLoopStationBuffer).not.toHaveBeenCalled();
        input.complete(source);
        await input.handle.terminal;
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('playing'));

        const committed = readSlot('slot-a');
        expect(committed).toMatchObject({ state: 'playing', lengthBeats: 0.08, layers: [{ layerIndex: 0 }] });
        const bufferId = committed?.audioBufferId;
        const buffer = bufferId && audio.buffers.get(bufferId);
        if (!buffer) {
            throw new Error('The committed slot did not own resident PCM');
        }
        expect(buffer.length).toBe(40);
        // 2 ms base + 1 ms output + 3 ms track alignment + 2 ms input at 1 kHz.
        expect(buffer.getChannelData(0)[8]).toBeCloseTo(0.8);
        expect(buffer.getChannelData(1)[11]).toBeCloseTo(-0.6);
        expect(audio.playLoopStationBuffer).toHaveBeenCalledExactlyOnceWith({ trackId: 'track-a', buffer, volume: 1 });
        const firstPlayback = audio.playLoopStationBuffer.mock.results[0]?.value as ReturnType<typeof playback>;
        stopSlot('slot-a');
        expect(firstPlayback.stop).toHaveBeenCalledTimes(1);
        expect(readSlot('slot-a')).toMatchObject({ state: 'stopped', audioBufferId: bufferId });
        triggerSlot('slot-a');
        expect(audio.playLoopStationBuffer).toHaveBeenLastCalledWith({ trackId: 'track-a', buffer, volume: 1 });
        expect(audio.playLoopStationBuffer).toHaveBeenCalledTimes(2);
    });

    it('ignores a late grant and terminal after Stop while a successor owns the slot', async () => {
        const old = capture();
        const current = capture();
        injectDependencies(beginLoopStationFirstPass, {
            startCapture: vi.fn().mockReturnValueOnce(old.handle).mockReturnValueOnce(current.handle),
        });

        toggleRecord('slot-a');
        stopSlot('slot-a');
        expect(old.handle.dispose).toHaveBeenCalledTimes(1);
        expect(readSlot('slot-a')).toMatchObject({ state: 'empty', layers: [] });
        toggleRecord('slot-a');
        old.firstFrame.resolve(FIRST_FRAME);
        old.complete();
        await Promise.all([old.handle.firstFrame, old.handle.terminal]);

        expect(readSlot('slot-a')).toMatchObject({ state: 'waiting', layers: [] });
        expect(current.handle.stop).not.toHaveBeenCalled();
        expect(current.handle.dispose).not.toHaveBeenCalled();
        expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
    });

    it('finalizes only one slot while another continues and cancels its terminal on Clear', async () => {
        const first = capture();
        const second = capture();
        injectDependencies(beginLoopStationFirstPass, {
            startCapture: vi.fn().mockReturnValueOnce(first.handle).mockReturnValueOnce(second.handle),
        });
        toggleRecord('slot-a');
        toggleRecord('slot-b');
        first.firstFrame.resolve(FIRST_FRAME);
        second.firstFrame.resolve(FIRST_FRAME);
        await Promise.all([first.handle.firstFrame, second.handle.firstFrame]);
        await vi.waitFor(() => {
            expect(readSlot('slot-a')?.state).toBe('recording');
            expect(readSlot('slot-b')?.state).toBe('recording');
        });
        toggleRecord('slot-a');
        expect(first.handle.stop).toHaveBeenCalledTimes(1);
        expect(second.handle.stop).not.toHaveBeenCalled();
        expect(readSlot('slot-b')?.state).toBe('recording');

        clearSlot('slot-a');
        first.complete();
        await first.handle.terminal;
        expect(first.handle.dispose).toHaveBeenCalledTimes(1);
        expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(readSlot('slot-a')).toMatchObject({ state: 'empty', layers: [] });
        stopAllSlots();
        expect(second.handle.dispose).toHaveBeenCalledTimes(1);
        expect(readSlot('slot-b')).toMatchObject({ state: 'empty', layers: [] });
    });

    it('returns to empty and announces a failed or too-short pass without publishing a buffer', async () => {
        const rejected = capture();
        const short = capture();
        injectDependencies(beginLoopStationFirstPass, {
            startCapture: vi.fn().mockReturnValueOnce(rejected.handle).mockReturnValueOnce(short.handle),
        });
        toggleRecord('slot-a');
        rejected.firstFrame.reject(new Error('Permission denied'));
        rejected.terminal.resolve({ kind: 'failed', reason: 'Permission denied' });
        await expect(rejected.handle.firstFrame).rejects.toThrow('Permission denied');
        await rejected.handle.terminal;
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('empty'));

        toggleRecord('slot-a');
        short.firstFrame.resolve(FIRST_FRAME);
        await short.handle.firstFrame;
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('recording'));
        toggleRecord('slot-a');
        short.complete(createBuffer(2, 4, SAMPLE_RATE));
        await short.handle.terminal;
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('empty'));

        expect(readSlot('slot-a')).toMatchObject({ state: 'empty', layers: [] });
        expect(notifyUser).toHaveBeenCalledTimes(2);
        expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(audio.playLoopStationBuffer).not.toHaveBeenCalled();
    });

    it('restarts a legacy stopped slot with zero layers and cancels its pending capture on project reset', async () => {
        loopStationStore.set({ ...loopStationStore.value!, slots: [slot('slot-a', { state: 'stopped' })] });
        const input = capture();
        injectDependencies(beginLoopStationFirstPass, { startCapture: vi.fn(() => input.handle) });
        toggleRecord('slot-a');
        expect(readSlot('slot-a')).toMatchObject({ state: 'waiting', layers: [] });
        resetLoopStationForProject();
        input.firstFrame.resolve(FIRST_FRAME);
        input.complete();
        await Promise.all([input.handle.firstFrame, input.handle.terminal]);
        expect(input.handle.dispose).toHaveBeenCalledTimes(1);
        expect(readSlot('slot-a')).toBeUndefined();
        expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
    });
});
