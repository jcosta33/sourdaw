import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createNativeMasterPcmRing,
    type NativeMasterPcmRing,
} from '../../../repositories/engineTransport/createNativeMasterPcmRing';
import { type MasterDisplayAnalysers } from '../../../repositories/webAudioEngine/createMasterDisplayAnalysers';

type EngineAnalyserFixture = {
    context: AudioContext;
    masterAnalyser: AnalyserNode;
    masterSpectrumAnalyser: AnalyserNode;
    masterAnalyserLeft: AnalyserNode;
    masterAnalyserRight: AnalyserNode;
};

const mocks = vi.hoisted(() => ({
    readAudioEngine: vi.fn(),
    createComposite: vi.fn(),
    readPcm: vi.fn(),
    animationRegister: vi.fn<(id: string, callback: () => void) => void>(),
    animationUnregister: vi.fn<(id: string) => void>(),
    playheadFeed: { running: false, epoch: 1 },
    liveSession: { audibleCarrier: false },
}));

vi.mock('../readAudioEngine', () => ({ readAudioEngine: mocks.readAudioEngine }));
vi.mock('../../../repositories/webAudioEngine/createMasterDisplayAnalysers', () => ({
    createMasterDisplayAnalysers: mocks.createComposite,
}));
vi.mock('../../../repositories/engineTransport/readEngineMasterPcm', () => ({
    readEngineMasterPcm: mocks.readPcm,
}));
vi.mock('../../livePlayback/nativeEnginePlayheadFeedState', () => ({
    nativeEnginePlayheadFeed: mocks.playheadFeed,
}));
vi.mock('../../livePlayback/nativeLiveGraphSessionState', () => ({
    nativeLiveGraphSession: mocks.liveSession,
}));
vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: { register: mocks.animationRegister, unregister: mocks.animationUnregister },
}));

type EngineMasterPcmResult = { frames: number; sampleRate: number };

function makeEngineFixture(context = new AudioContext()): EngineAnalyserFixture {
    return {
        context,
        masterAnalyser: context.createAnalyser(),
        masterSpectrumAnalyser: context.createAnalyser(),
        masterAnalyserLeft: context.createAnalyser(),
        masterAnalyserRight: context.createAnalyser(),
    };
}

function makeComposite(context: AudioContext): MasterDisplayAnalysers & { ring: NativeMasterPcmRing } {
    return {
        context,
        mono: context.createAnalyser(),
        spectrum: context.createAnalyser(),
        left: context.createAnalyser(),
        right: context.createAnalyser(),
        ring: createNativeMasterPcmRing(),
        dispose: vi.fn(),
    };
}

async function loadGetters() {
    const [analyser, spectrum, stereo] = await Promise.all([
        import('../getMasterAnalyser'),
        import('../getMasterSpectrumAnalyser'),
        import('../getMasterStereoAnalysers'),
    ]);
    return {
        getMasterAnalyser: analyser.getMasterAnalyser,
        getMasterSpectrumAnalyser: spectrum.getMasterSpectrumAnalyser,
        getMasterStereoAnalysers: stereo.getMasterStereoAnalysers,
    };
}

function lastTick(): () => void {
    const calls = mocks.animationRegister.mock.calls;
    const entry = calls[calls.length - 1];
    if (!entry) {
        throw new Error('Native master PCM pump was never registered on animationScheduler');
    }
    return entry[1];
}

function leftRingHeader(ring: NativeMasterPcmRing): Int32Array {
    return new Int32Array(ring.sab, 0, 4);
}

function writePcmResult(
    left: Float32Array,
    right: Float32Array,
    frames: number,
    sampleRate: number,
    seed: number
): EngineMasterPcmResult {
    for (let index = 0; index < frames; index++) {
        left[index] = seed + index * 0.01;
        right[index] = seed - index * 0.01;
    }
    return { frames, sampleRate };
}

describe('master native analysis selection and pump', () => {
    beforeEach(() => {
        vi.resetModules();
        mocks.readAudioEngine.mockReset();
        mocks.createComposite.mockReset();
        mocks.readPcm.mockReset();
        mocks.animationRegister.mockReset();
        mocks.animationUnregister.mockReset();
        mocks.playheadFeed.running = false;
        mocks.playheadFeed.epoch = 1;
        mocks.liveSession.audibleCarrier = false;
        mocks.readPcm.mockResolvedValue({ frames: 0, sampleRate: 48_000 });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.resetModules();
    });

    it('returns original Web Audio analysers by identity while native carrier or feed is inactive', async () => {
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        const getters = await loadGetters();

        // audibleCarrier false and playhead feed not running.
        expect(getters.getMasterAnalyser()).toBe(engine.masterAnalyser);
        expect(getters.getMasterSpectrumAnalyser()).toBe(engine.masterSpectrumAnalyser);
        const stereo = getters.getMasterStereoAnalysers();
        expect(stereo.left).toBe(engine.masterAnalyserLeft);
        expect(stereo.right).toBe(engine.masterAnalyserRight);

        // audibleCarrier true alone is not enough without a running playhead feed.
        mocks.liveSession.audibleCarrier = true;
        expect(getters.getMasterAnalyser()).toBe(engine.masterAnalyser);
        expect(mocks.createComposite).not.toHaveBeenCalled();
        expect(mocks.animationRegister).not.toHaveBeenCalled();
    });

    it('returns composite analysers while native is active, caches one bus, and pumps decoded PCM into its SAB ring', async () => {
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;
        mocks.readPcm.mockImplementation((maxFrames: number, left: Float32Array, right: Float32Array) =>
            Promise.resolve(writePcmResult(left, right, 4, 44_100, 0.25))
        );
        const getters = await loadGetters();

        expect(getters.getMasterAnalyser()).toBe(composite.mono);
        expect(getters.getMasterSpectrumAnalyser()).toBe(composite.spectrum);
        const stereo = getters.getMasterStereoAnalysers();
        expect(stereo.left).toBe(composite.left);
        expect(stereo.right).toBe(composite.right);

        // Repeat calls across all three getters reuse the single composite instance.
        getters.getMasterAnalyser();
        getters.getMasterSpectrumAnalyser();
        expect(mocks.createComposite).toHaveBeenCalledTimes(1);
        expect(mocks.animationRegister).toHaveBeenCalledTimes(1);

        lastTick()();
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);
        expect(mocks.readPcm).toHaveBeenCalledWith(8_192, expect.any(Float32Array), expect.any(Float32Array));
        const header = leftRingHeader(composite.ring);
        await vi.waitFor(() => expect(Atomics.load(header, 0)).toBe(4));

        // Left channel starts at SAB byte offset 64 and holds the decoded values.
        const leftSamples = new Float32Array(composite.ring.sab, 64, 4);
        expect(Array.from(leftSamples)).toEqual([
            Math.fround(0.25),
            Math.fround(0.26),
            Math.fround(0.27),
            Math.fround(0.28),
        ]);
        expect(new Float32Array(composite.ring.sab, 16, 1)[0]).toBeCloseTo(44_100, 4);
    });

    it('keeps at most one poll in flight per epoch and drops responses from a stopped run', async () => {
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;

        const first = Promise.withResolvers<EngineMasterPcmResult>();
        const second = Promise.withResolvers<EngineMasterPcmResult>();
        mocks.readPcm
            .mockImplementationOnce((_maxFrames: number, left: Float32Array, right: Float32Array) =>
                first.promise.then((chunk) => {
                    writePcmResult(left, right, chunk.frames, chunk.sampleRate, 0.9);
                    return chunk;
                })
            )
            .mockImplementationOnce((_maxFrames: number, left: Float32Array, right: Float32Array) =>
                second.promise.then((chunk) => {
                    writePcmResult(left, right, chunk.frames, chunk.sampleRate, 0.5);
                    return chunk;
                })
            );
        const getters = await loadGetters();

        getters.getMasterAnalyser();
        const tick = lastTick();
        tick();
        tick();
        tick();
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);

        // Transport stop lands while the first IPC poll is unanswered: pump unregisters and run epoch advances.
        mocks.liveSession.audibleCarrier = false;
        expect(getters.getMasterAnalyser()).toBe(engine.masterAnalyser);
        expect(mocks.animationUnregister).toHaveBeenCalledWith('audio-engine/native-master-pcm-display');

        // Restart a new native run before poll #1 settles, then issue poll #2.
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.epoch = 2;
        getters.getMasterAnalyser();
        lastTick()();
        expect(mocks.readPcm).toHaveBeenCalledTimes(2);

        // Stale poll #1 resolves with 12 frames of seed 0.9 — must never touch the ring.
        first.resolve({ frames: 12, sampleRate: 48_000 });
        // Current poll #2 resolves with 5 frames of seed 0.5.
        second.resolve({ frames: 5, sampleRate: 48_000 });

        const header = leftRingHeader(composite.ring);
        await vi.waitFor(() => expect(Atomics.load(header, 0)).toBe(5));
        // Both left samples must be from poll #2's seed, never poll #1's.
        expect(Array.from(new Float32Array(composite.ring.sab, 64, 5))).toEqual(
            Array.from({ length: 5 }, (_, index) => Math.fround(0.5 + index * 0.01))
        );
    });

    it('falls back to Web Audio analysers when composite creation fails and recovers on a later poll after a rejection', async () => {
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        mocks.createComposite.mockReturnValueOnce(null);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;
        const getters = await loadGetters();

        expect(getters.getMasterAnalyser()).toBe(engine.masterAnalyser);
        expect(getters.getMasterSpectrumAnalyser()).toBe(engine.masterSpectrumAnalyser);
        expect(getters.getMasterStereoAnalysers().left).toBe(engine.masterAnalyserLeft);
        expect(mocks.animationRegister).not.toHaveBeenCalled();

        // Composite now builds; first poll rejects (engine mutex busy) and the next poll still lands PCM.
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.readPcm
            .mockRejectedValueOnce(new Error('engine mutex poisoned for one poll'))
            .mockImplementation((maxFrames: number, left: Float32Array, right: Float32Array) =>
                Promise.resolve(writePcmResult(left, right, 6, 48_000, 0.125))
            );

        expect(getters.getMasterAnalyser()).toBe(composite.mono);
        const tick = lastTick();
        tick();

        const header = leftRingHeader(composite.ring);
        await vi.waitFor(() => {
            if (Atomics.load(header, 0) !== 6) {
                tick();
            }
            expect(Atomics.load(header, 0)).toBe(6);
        });
    });

    it('disposes and rebuilds the composite when the AudioContext identity changes and flushes on native session epoch change', async () => {
        const contextA = new AudioContext();
        const contextB = new AudioContext();
        const engineA = makeEngineFixture(contextA);
        const engineB = makeEngineFixture(contextB);
        mocks.readAudioEngine.mockReturnValue(engineA);
        const compositeA = makeComposite(contextA);
        const compositeB = makeComposite(contextB);
        mocks.createComposite.mockReturnValueOnce(compositeA).mockReturnValueOnce(compositeB);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;
        const getters = await loadGetters();

        expect(getters.getMasterAnalyser()).toBe(compositeA.mono);
        mocks.readAudioEngine.mockReturnValue(engineB);
        expect(getters.getMasterAnalyser()).toBe(compositeB.mono);
        expect(compositeA.dispose).toHaveBeenCalledOnce();
        expect(mocks.createComposite).toHaveBeenCalledTimes(2);

        // Native playhead session restart (epoch change) flushes SAB generation so old PCM never loops.
        const headerB = leftRingHeader(compositeB.ring);
        const genBefore = Atomics.load(headerB, 1);
        mocks.playheadFeed.epoch += 1;
        lastTick()();
        expect(Atomics.load(headerB, 1)).toBe(genBefore + 1);
    });

    it('self-unregisters on tick when native carrier stops without a getter call even with IPC in flight', async () => {
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;

        const inFlight = Promise.withResolvers<EngineMasterPcmResult>();
        mocks.readPcm.mockReturnValueOnce(inFlight.promise);
        const getters = await loadGetters();
        getters.getMasterAnalyser();
        const tick = lastTick();
        tick();
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);

        // Native carrier stops; no view calls any getter again before the next scheduler tick.
        mocks.liveSession.audibleCarrier = false;
        tick();

        expect(mocks.animationUnregister).toHaveBeenCalledExactlyOnceWith('audio-engine/native-master-pcm-display');
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);

        // Restart native and resolve the old in-flight request: its stale frames must never enter the ring.
        mocks.readPcm.mockImplementation((maxFrames: number, left: Float32Array, right: Float32Array) =>
            Promise.resolve(writePcmResult(left, right, 3, 48_000, 0.2))
        );
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.epoch = 2;
        getters.getMasterAnalyser();
        lastTick()();
        inFlight.resolve({ frames: 8, sampleRate: 48_000 });

        const header = leftRingHeader(composite.ring);
        await vi.waitFor(() => expect(Atomics.load(header, 0)).toBe(3));
        expect(mocks.animationRegister).toHaveBeenCalledTimes(2);
    });

    it('self-unregisters after more than 250 ms without a consumer getter call and restarts cleanly with a ring flush', async () => {
        let nowMs = 10_000;
        vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;
        mocks.readPcm.mockImplementation((maxFrames: number, left: Float32Array, right: Float32Array) =>
            Promise.resolve(writePcmResult(left, right, 2, 48_000, 0.1))
        );
        const getters = await loadGetters();

        expect(getters.getMasterAnalyser()).toBe(composite.mono);
        const tick = lastTick();
        expect(mocks.animationRegister).toHaveBeenCalledTimes(1);

        // Exactly 250 ms is still inside the consumer-observation window.
        nowMs += 250;
        tick();
        expect(mocks.animationUnregister).not.toHaveBeenCalled();
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);

        // 251 ms with no getter call self-stops before the in-flight latch check and unregisters.
        nowMs += 1;
        tick();
        expect(mocks.animationUnregister).toHaveBeenCalledExactlyOnceWith('audio-engine/native-master-pcm-display');
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);

        // Further stray ticks after self-stop neither poll nor unregister twice.
        nowMs += 500;
        tick();
        expect(mocks.animationUnregister).toHaveBeenCalledTimes(1);
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);

        // A subsequent consumer getter call restarts the pump cleanly and flushes the ring.
        const header = leftRingHeader(composite.ring);
        const genBeforeRestart = Atomics.load(header, 1);
        nowMs += 16;
        expect(getters.getMasterAnalyser()).toBe(composite.mono);
        expect(mocks.animationRegister).toHaveBeenCalledTimes(2);
        expect(mocks.animationUnregister).toHaveBeenCalledTimes(1);
        expect(Atomics.load(header, 1)).toBe(genBeforeRestart + 1);

        lastTick()();
        expect(mocks.readPcm).toHaveBeenCalledTimes(2);
    });
});
