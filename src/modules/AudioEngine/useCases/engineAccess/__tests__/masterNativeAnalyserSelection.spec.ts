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

type EngineMasterPcmResult = { frames: number; sampleRate: number };

const FEED_ID = 'audio-engine/native-master-pcm-display';
const LEFT_BYTE_OFFSET = 64;
const RIGHT_BYTE_OFFSET = LEFT_BYTE_OFFSET + 48_000 * 4;

const mocks = vi.hoisted(() => ({
    readAudioEngine: vi.fn(),
    createComposite: vi.fn(),
    readPcm: vi.fn(),
    resetPcm: vi.fn(),
    animationRegister: vi.fn<(id: string, callback: () => void) => void>(),
    animationUnregister: vi.fn<(id: string) => void>(),
    order: [] as string[],
    playheadFeed: { running: false, epoch: 1, rearmEpoch: 0 },
    liveSession: { audibleCarrier: false },
}));

vi.mock('../readAudioEngine', () => ({ readAudioEngine: mocks.readAudioEngine }));
vi.mock('../../../repositories/webAudioEngine/createMasterDisplayAnalysers', () => ({
    createMasterDisplayAnalysers: mocks.createComposite,
}));
vi.mock('../../../repositories/engineTransport/readEngineMasterPcm', () => ({
    readEngineMasterPcm: mocks.readPcm,
}));
vi.mock('../../../repositories/engineTransport/resetEngineMasterPcm', () => ({
    resetEngineMasterPcm: mocks.resetPcm,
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
        analysisBus: context.createGain(),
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

// Uses exact binary fractions (1/16 steps) so Float32 ring comparisons need no rounding tolerance.
function writePcmResult(
    left: Float32Array,
    right: Float32Array,
    frames: number,
    sampleRate: number,
    seed: number
): EngineMasterPcmResult {
    for (let index = 0; index < frames; index++) {
        left[index] = seed + index * 0.0625;
        right[index] = seed - index * 0.0625;
    }
    return { frames, sampleRate };
}

async function driveTicksUntil(tick: () => void, done: () => boolean): Promise<void> {
    await vi.waitFor(
        () => {
            if (!done()) {
                tick();
            }
            expect(done()).toBe(true);
        },
        { timeout: 5_000 }
    );
}

describe('master native analysis selection and pump', () => {
    beforeEach(() => {
        vi.resetModules();
        mocks.readAudioEngine.mockReset();
        mocks.createComposite.mockReset();
        mocks.readPcm.mockReset();
        mocks.resetPcm.mockReset();
        mocks.animationRegister.mockReset();
        mocks.animationUnregister.mockReset();
        mocks.order.length = 0;
        mocks.playheadFeed.running = false;
        mocks.playheadFeed.epoch = 1;
        mocks.playheadFeed.rearmEpoch = 0;
        mocks.liveSession.audibleCarrier = false;
        mocks.readPcm.mockResolvedValue({ frames: 0, sampleRate: 48_000 });
        mocks.resetPcm.mockImplementation(() => {
            mocks.order.push('reset');
            return Promise.resolve().then(() => mocks.order.push('reset-done'));
        });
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

        expect(getters.getMasterAnalyser()).toBe(engine.masterAnalyser);
        expect(getters.getMasterSpectrumAnalyser()).toBe(engine.masterSpectrumAnalyser);
        const stereo = getters.getMasterStereoAnalysers();
        expect(stereo.left).toBe(engine.masterAnalyserLeft);
        expect(stereo.right).toBe(engine.masterAnalyserRight);

        mocks.liveSession.audibleCarrier = true;
        expect(getters.getMasterAnalyser()).toBe(engine.masterAnalyser);
        expect(mocks.createComposite).not.toHaveBeenCalled();
        expect(mocks.animationRegister).not.toHaveBeenCalled();
        expect(mocks.resetPcm).not.toHaveBeenCalled();
        expect(mocks.readPcm).not.toHaveBeenCalled();
    });

    it('drains Rust PCM before the first read, writes distinct L/R PCM into SAB, and resets only once per run', async () => {
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;
        const leftChunk = [0.25, 0.5, 0.75, 1];
        const rightChunk = [-0.125, -0.25, -0.375, -0.5];
        mocks.readPcm
            .mockImplementationOnce((_maxFrames: number, left: Float32Array, right: Float32Array) => {
                mocks.order.push('read');
                left.set(leftChunk);
                right.set(rightChunk);
                return Promise.resolve({ frames: 4, sampleRate: 44_100 });
            })
            .mockImplementation((_maxFrames: number, left: Float32Array, right: Float32Array) =>
                Promise.resolve(writePcmResult(left, right, 0, 48_000, 0))
            );
        const getters = await loadGetters();

        expect(getters.getMasterAnalyser()).toBe(composite.mono);
        expect(getters.getMasterSpectrumAnalyser()).toBe(composite.spectrum);
        const stereo = getters.getMasterStereoAnalysers();
        expect(stereo.left).toBe(composite.left);
        expect(stereo.right).toBe(composite.right);
        getters.getMasterAnalyser();
        expect(mocks.createComposite).toHaveBeenCalledTimes(1);
        expect(mocks.animationRegister).toHaveBeenCalledTimes(1);
        expect(mocks.readPcm).not.toHaveBeenCalled();

        const tick = lastTick();
        tick();
        expect(mocks.resetPcm).toHaveBeenCalledTimes(1);
        expect(mocks.readPcm).not.toHaveBeenCalled();

        await driveTicksUntil(tick, () => mocks.readPcm.mock.calls.length > 0);
        const header = leftRingHeader(composite.ring);
        await vi.waitFor(() => expect(Atomics.load(header, 0)).toBe(4));

        expect(mocks.order).toEqual(['reset', 'reset-done', 'read']);
        expect(Array.from(new Float32Array(composite.ring.sab, LEFT_BYTE_OFFSET, 4))).toEqual(leftChunk);
        expect(Array.from(new Float32Array(composite.ring.sab, RIGHT_BYTE_OFFSET, 4))).toEqual(rightChunk);
        expect(new Float32Array(composite.ring.sab, 16, 1)[0]).toBe(44_100);

        await driveTicksUntil(tick, () => mocks.readPcm.mock.calls.length >= 2);
        expect(mocks.resetPcm).toHaveBeenCalledTimes(1);
        expect(Atomics.load(header, 0)).toBe(4);
    });

    it('keeps at most one normal read in flight across stop/restart and drops stale responses', async () => {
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
                    writePcmResult(left, right, chunk.frames, chunk.sampleRate, 0.875);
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
        await driveTicksUntil(tick, () => mocks.readPcm.mock.calls.length > 0);
        tick();
        tick();
        tick();
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);

        mocks.liveSession.audibleCarrier = false;
        expect(getters.getMasterAnalyser()).toBe(engine.masterAnalyser);
        expect(mocks.animationUnregister).toHaveBeenCalledWith(FEED_ID);

        // Restart while poll #1 is still unanswered: its readInFlight latch still blocks poll #2.
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.epoch = 2;
        getters.getMasterAnalyser();
        await driveTicksUntil(tick, () => mocks.order.filter((entry) => entry === 'reset-done').length >= 2);
        await Promise.resolve();
        await Promise.resolve();
        const restartTick = lastTick();
        restartTick();
        restartTick();
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);

        // Stale poll #1 settles now: dropped by epoch and releases the read latch for poll #2.
        first.resolve({ frames: 12, sampleRate: 48_000 });
        await driveTicksUntil(restartTick, () => mocks.readPcm.mock.calls.length >= 2);
        const header = leftRingHeader(composite.ring);
        expect(Atomics.load(header, 0)).toBe(0);

        second.resolve({ frames: 5, sampleRate: 48_000 });
        await vi.waitFor(() => expect(Atomics.load(header, 0)).toBe(5));
        expect(Array.from(new Float32Array(composite.ring.sab, LEFT_BYTE_OFFSET, 5))).toEqual(
            Array.from({ length: 5 }, (_, index) => 0.5 + index * 0.0625)
        );
    });

    it('handles Stance 1 B2 in-place rearm without getter call: flush, Rust reset, drop pre-rearm poll, resume fresh PCM', async () => {
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;
        mocks.playheadFeed.epoch = 3;
        mocks.playheadFeed.rearmEpoch = 10;

        const pDeferred = Promise.withResolvers<EngineMasterPcmResult>();
        const resetTwo = Promise.withResolvers<void>();
        let outerPromise: Promise<EngineMasterPcmResult> = Promise.resolve({ frames: 0, sampleRate: 48_000 });
        mocks.readPcm
            .mockImplementationOnce((_maxFrames: number, left: Float32Array, right: Float32Array) => {
                outerPromise = pDeferred.promise.then(() => writePcmResult(left, right, 12, 48_000, 0.875));
                return outerPromise;
            })
            .mockImplementation((_maxFrames: number, left: Float32Array, right: Float32Array) =>
                Promise.resolve(writePcmResult(left, right, 4, 48_000, 0.125))
            );
        mocks.resetPcm
            .mockImplementationOnce(() => Promise.resolve())
            .mockImplementationOnce(() => resetTwo.promise)
            .mockImplementation(() => Promise.resolve());
        const getters = await loadGetters();

        expect(getters.getMasterAnalyser()).toBe(composite.mono);
        const tick = lastTick();
        await driveTicksUntil(tick, () => mocks.readPcm.mock.calls.length === 1);

        const header = leftRingHeader(composite.ring);
        const genBefore = Atomics.load(header, 1);

        // In-place rearm while feed stays running and no view calls a getter: a single tick must react.
        mocks.playheadFeed.rearmEpoch = 11;
        tick();
        expect(Atomics.load(header, 1)).toBe(genBefore + 1);
        expect(mocks.animationUnregister).not.toHaveBeenCalled();
        expect(mocks.resetPcm).toHaveBeenCalledTimes(2);
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);

        // While the post-rearm Rust drain is in flight, extra ticks queue neither resets nor reads.
        tick();
        expect(Atomics.load(header, 1)).toBe(genBefore + 1);
        expect(mocks.resetPcm).toHaveBeenCalledTimes(2);
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);

        let staleSettled = false;
        void outerPromise.then(() => {
            staleSettled = true;
            return;
        });
        pDeferred.resolve({ frames: 12, sampleRate: 48_000 });
        await vi.waitFor(() => expect(staleSettled).toBe(true));
        await Promise.resolve();

        // Stale 12-frame poll #1 was dropped, and no new read started before reset #2 settled.
        expect(Atomics.load(header, 0)).toBe(0);
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);

        resetTwo.resolve();
        await driveTicksUntil(tick, () => Atomics.load(header, 0) === 4);
        expect(Array.from(new Float32Array(composite.ring.sab, LEFT_BYTE_OFFSET, 4))).toEqual([
            0.125, 0.1875, 0.25, 0.3125,
        ]);
        expect(mocks.resetPcm).toHaveBeenCalledTimes(2);
        expect(mocks.animationUnregister).not.toHaveBeenCalled();
    });

    it('drops a read issued before a rearmEpoch bump when it settles before any flush tick runs', async () => {
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;
        mocks.playheadFeed.rearmEpoch = 20;

        const stale = Promise.withResolvers<EngineMasterPcmResult>();
        let returnedRead: Promise<EngineMasterPcmResult> = Promise.resolve({ frames: 0, sampleRate: 48_000 });
        mocks.readPcm
            .mockImplementationOnce((_maxFrames: number, left: Float32Array, right: Float32Array) => {
                returnedRead = stale.promise.then((chunk) => {
                    writePcmResult(left, right, chunk.frames, chunk.sampleRate, 0.875);
                    return chunk;
                });
                return returnedRead;
            })
            .mockImplementation((_maxFrames: number, left: Float32Array, right: Float32Array) =>
                Promise.resolve(writePcmResult(left, right, 4, 48_000, 0.25))
            );
        const getters = await loadGetters();

        expect(getters.getMasterAnalyser()).toBe(composite.mono);
        const tick = lastTick();
        await driveTicksUntil(tick, () => mocks.readPcm.mock.calls.length === 1);

        const header = leftRingHeader(composite.ring);
        const genBeforeBump = Atomics.load(header, 1);
        expect(Atomics.load(header, 0)).toBe(0);

        // Live discontinuity counter advances with NO pump tick in between, so the
        // pump's observedRearmEpoch has not been synced yet when the read settles.
        mocks.playheadFeed.rearmEpoch = 21;
        stale.resolve({ frames: 6, sampleRate: 48_000 });
        await returnedRead;
        await Promise.resolve();

        expect(Atomics.load(header, 1)).toBe(genBeforeBump);
        expect(Atomics.load(header, 0)).toBe(0);
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);
        expect(mocks.animationUnregister).not.toHaveBeenCalled();

        // The next tick still performs the deferred flush and Rust drain, then fresh PCM flows.
        await driveTicksUntil(tick, () => Atomics.load(header, 0) === 4);
        expect(Array.from(new Float32Array(composite.ring.sab, LEFT_BYTE_OFFSET, 4))).toEqual([
            0.25, 0.3125, 0.375, 0.4375,
        ]);
        expect(mocks.resetPcm).toHaveBeenCalledTimes(2);
        expect(mocks.animationUnregister).not.toHaveBeenCalled();
    });

    it('reports native PCM as recent from a write until 250 ms have passed', async () => {
        let nowMs = 10_000;
        vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;
        mocks.readPcm.mockImplementationOnce((_maxFrames: number, left: Float32Array, right: Float32Array) =>
            Promise.resolve(writePcmResult(left, right, 4, 48_000, 0.125))
        );
        const { getNativeMasterDisplayAnalysers } = await import('../nativeMasterDisplayFeed');
        const { hasRecentNativeMasterPcm } = await import('../hasRecentNativeMasterPcm');

        expect(getNativeMasterDisplayAnalysers()).toBe(composite);
        expect(hasRecentNativeMasterPcm()).toBe(false);

        const header = leftRingHeader(composite.ring);
        await driveTicksUntil(lastTick(), () => Atomics.load(header, 0) === 4);
        expect(hasRecentNativeMasterPcm()).toBe(true);

        nowMs += 250;
        expect(hasRecentNativeMasterPcm()).toBe(true);
        nowMs += 1;
        expect(hasRecentNativeMasterPcm()).toBe(false);
    });

    it.each([
        {
            event: 'a rearm flush',
            happen: (_getAnalysers: () => unknown) => {
                mocks.playheadFeed.rearmEpoch += 1;
                lastTick()();
            },
        },
        {
            event: 'the feed stopping and starting again',
            happen: (getAnalysers: () => unknown) => {
                mocks.playheadFeed.running = false;
                getAnalysers();
                mocks.playheadFeed.running = true;
                getAnalysers();
            },
        },
        {
            event: 'the composite being rebuilt on a new context',
            happen: (getAnalysers: () => unknown) => {
                const engine = makeEngineFixture();
                mocks.readAudioEngine.mockReturnValue(engine);
                mocks.createComposite.mockReturnValue(makeComposite(engine.context));
                getAnalysers();
            },
        },
    ])('no longer reports native PCM as recent after $event', async ({ happen }) => {
        vi.spyOn(performance, 'now').mockImplementation(() => 10_000);
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;
        mocks.readPcm.mockImplementationOnce((_maxFrames: number, left: Float32Array, right: Float32Array) =>
            Promise.resolve(writePcmResult(left, right, 4, 48_000, 0.125))
        );
        const { getNativeMasterDisplayAnalysers } = await import('../nativeMasterDisplayFeed');
        const { hasRecentNativeMasterPcm } = await import('../hasRecentNativeMasterPcm');
        getNativeMasterDisplayAnalysers();
        const header = leftRingHeader(composite.ring);
        await driveTicksUntil(lastTick(), () => Atomics.load(header, 0) === 4);
        expect(hasRecentNativeMasterPcm()).toBe(true);

        happen(getNativeMasterDisplayAnalysers);

        expect(hasRecentNativeMasterPcm()).toBe(false);
    });

    it('falls back to Web Audio analysers when composite creation fails and recovers after restart', async () => {
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValueOnce(null).mockReturnValue(composite);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;
        const getters = await loadGetters();

        expect(getters.getMasterAnalyser()).toBe(engine.masterAnalyser);
        expect(mocks.animationRegister).not.toHaveBeenCalled();

        mocks.readPcm
            .mockRejectedValueOnce(new Error('engine mutex busy for one poll'))
            .mockImplementation((_maxFrames: number, left: Float32Array, right: Float32Array) =>
                Promise.resolve(writePcmResult(left, right, 6, 48_000, 0.125))
            );

        mocks.playheadFeed.running = false;
        expect(getters.getMasterAnalyser()).toBe(engine.masterAnalyser);
        mocks.playheadFeed.running = true;

        expect(getters.getMasterAnalyser()).toBe(composite.mono);
        const header = leftRingHeader(composite.ring);
        await driveTicksUntil(lastTick(), () => Atomics.load(header, 0) === 6);

        expect(Atomics.load(header, 0)).toBe(6);
        expect(mocks.readPcm.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('disposes and rebuilds the composite on AudioContext change and flushes plus resets Rust on feed epoch change', async () => {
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

        const headerB = leftRingHeader(compositeB.ring);
        const genBefore = Atomics.load(headerB, 1);
        const resetsBefore = mocks.resetPcm.mock.calls.length;
        mocks.playheadFeed.epoch += 1;
        lastTick()();

        expect(Atomics.load(headerB, 1)).toBe(genBefore + 1);
        expect(mocks.resetPcm.mock.calls.length).toBeGreaterThan(resetsBefore);
        expect(mocks.animationUnregister).toHaveBeenCalledWith(FEED_ID);
    });

    it('self-unregisters on tick when native carrier stops without a getter call even with IPC in flight', async () => {
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;

        const inFlight = Promise.withResolvers<EngineMasterPcmResult>();
        mocks.readPcm
            .mockReturnValueOnce(inFlight.promise)
            .mockImplementation((_maxFrames: number, left: Float32Array, right: Float32Array) =>
                Promise.resolve(writePcmResult(left, right, 3, 48_000, 0.25))
            );
        const getters = await loadGetters();
        getters.getMasterAnalyser();
        const tick = lastTick();
        await driveTicksUntil(tick, () => mocks.readPcm.mock.calls.length > 0);

        mocks.liveSession.audibleCarrier = false;
        tick();
        expect(mocks.animationUnregister).toHaveBeenCalledExactlyOnceWith(FEED_ID);
        expect(mocks.readPcm).toHaveBeenCalledTimes(1);

        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.epoch = 2;
        getters.getMasterAnalyser();
        const restartTick = lastTick();
        inFlight.resolve({ frames: 8, sampleRate: 48_000 });

        const header = leftRingHeader(composite.ring);
        await driveTicksUntil(restartTick, () => Atomics.load(header, 0) === 3);
        expect(Atomics.load(header, 0)).toBe(3);
        expect(mocks.animationRegister).toHaveBeenCalledTimes(2);
        expect(mocks.resetPcm).toHaveBeenCalledTimes(2);
    });

    it('self-unregisters after 251 ms idle (not at exactly 250 ms) and restarts cleanly with flush and Rust drain', async () => {
        let nowMs = 10_000;
        vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.liveSession.audibleCarrier = true;
        mocks.playheadFeed.running = true;
        mocks.readPcm.mockImplementation((_maxFrames: number, left: Float32Array, right: Float32Array) =>
            Promise.resolve(writePcmResult(left, right, 4, 48_000, 0.125))
        );
        const getters = await loadGetters();

        expect(getters.getMasterAnalyser()).toBe(composite.mono);
        const tick = lastTick();
        await driveTicksUntil(tick, () => mocks.readPcm.mock.calls.length > 0);
        const header = leftRingHeader(composite.ring);
        await vi.waitFor(() => expect(Atomics.load(header, 0)).toBe(4));

        nowMs += 250;
        tick();
        expect(mocks.animationUnregister).not.toHaveBeenCalled();
        const readsBeforeIdleStop = mocks.readPcm.mock.calls.length;

        nowMs += 1;
        tick();
        expect(mocks.animationUnregister).toHaveBeenCalledExactlyOnceWith(FEED_ID);
        expect(mocks.readPcm).toHaveBeenCalledTimes(readsBeforeIdleStop);

        tick();
        expect(mocks.animationUnregister).toHaveBeenCalledTimes(1);
        expect(mocks.readPcm).toHaveBeenCalledTimes(readsBeforeIdleStop);

        const genBeforeRestart = Atomics.load(header, 1);
        const resetsBeforeRestart = mocks.resetPcm.mock.calls.length;
        const cursorBeforeRestart = Atomics.load(header, 0);
        nowMs += 16;
        expect(getters.getMasterAnalyser()).toBe(composite.mono);
        expect(mocks.animationRegister).toHaveBeenCalledTimes(2);
        expect(mocks.animationUnregister).toHaveBeenCalledTimes(1);
        expect(Atomics.load(header, 1)).toBe(genBeforeRestart + 1);

        await driveTicksUntil(lastTick(), () => Atomics.load(header, 0) > cursorBeforeRestart);
        expect(mocks.resetPcm.mock.calls.length).toBeGreaterThan(resetsBeforeRestart);
        expect(Atomics.load(header, 0)).toBeGreaterThan(cursorBeforeRestart);
    });

    it('negative-caches composite creation failure per context and re-probes after native feed restarts', async () => {
        mocks.playheadFeed.running = true;
        mocks.liveSession.audibleCarrier = true;
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        mocks.createComposite.mockReturnValue(null);
        const { getNativeMasterDisplayAnalysers } = await import('../nativeMasterDisplayFeed');
        const getters = await loadGetters();

        const results: AnalyserNode[] = [];
        for (let index = 0; index < 180; index++) {
            results.push(getters.getMasterSpectrumAnalyser());
        }

        expect(results.every((value) => value === engine.masterSpectrumAnalyser)).toBe(true);
        expect(mocks.createComposite).toHaveBeenCalledTimes(1);
        expect(mocks.animationRegister).not.toHaveBeenCalled();

        mocks.playheadFeed.running = false;
        expect(getNativeMasterDisplayAnalysers()).toBeNull();

        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.playheadFeed.running = true;

        expect(getNativeMasterDisplayAnalysers()).toBe(composite);
        expect(mocks.createComposite).toHaveBeenCalledTimes(2);
        expect(mocks.animationRegister).toHaveBeenCalledTimes(1);
    });

    it('retries composite creation once on a new engine context after a prior context failed', async () => {
        mocks.playheadFeed.running = true;
        mocks.liveSession.audibleCarrier = true;
        const engineA = makeEngineFixture();
        const engineB = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engineA);
        mocks.createComposite.mockReturnValue(null);
        const { getNativeMasterDisplayAnalysers } = await import('../nativeMasterDisplayFeed');

        expect(getNativeMasterDisplayAnalysers()).toBeNull();
        expect(getNativeMasterDisplayAnalysers()).toBeNull();
        expect(mocks.createComposite).toHaveBeenCalledTimes(1);

        const compositeB = makeComposite(engineB.context);
        mocks.readAudioEngine.mockReturnValue(engineB);
        mocks.createComposite.mockReturnValue(compositeB);

        expect(getNativeMasterDisplayAnalysers()).toBe(compositeB);
        expect(mocks.createComposite).toHaveBeenCalledTimes(2);
        expect(mocks.createComposite).toHaveBeenLastCalledWith(engineB);
    });

    it('throttles repeated reset failure warnings within the backoff window and resets after recovery', async () => {
        let nowMs = 10_000;
        vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
        mocks.playheadFeed.running = true;
        mocks.liveSession.audibleCarrier = true;
        const engine = makeEngineFixture();
        mocks.readAudioEngine.mockReturnValue(engine);
        const composite = makeComposite(engine.context);
        mocks.createComposite.mockReturnValue(composite);
        mocks.resetPcm.mockRejectedValue(new Error('ipc down'));
        const { logger } = await import('#/infra/logger/appLogger');
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const { getNativeMasterDisplayAnalysers } = await import('../nativeMasterDisplayFeed');

        expect(getNativeMasterDisplayAnalysers()).toBe(composite);
        expect(mocks.animationRegister).toHaveBeenCalledTimes(1);
        const tick = lastTick();
        const advanceTick = () => {
            nowMs += 16;
            getNativeMasterDisplayAnalysers();
            tick();
        };

        await driveTicksUntil(advanceTick, () => warn.mock.calls.length > 0);
        expect(warn).toHaveBeenCalledTimes(1);

        const callsAtFirstWarn = mocks.resetPcm.mock.calls.length;
        for (let index = 0; index < 5; index++) {
            await driveTicksUntil(advanceTick, () => mocks.resetPcm.mock.calls.length > callsAtFirstWarn + index);
        }

        expect(mocks.resetPcm.mock.calls.length).toBeGreaterThanOrEqual(callsAtFirstWarn + 5);
        expect(warn).toHaveBeenCalledTimes(1);

        nowMs += 10_000;
        getNativeMasterDisplayAnalysers();
        await driveTicksUntil(advanceTick, () => warn.mock.calls.length >= 2);
        expect(warn).toHaveBeenCalledTimes(2);

        mocks.resetPcm.mockResolvedValue(undefined);
        await driveTicksUntil(advanceTick, () => mocks.readPcm.mock.calls.length > 0);
        expect(warn).toHaveBeenCalledTimes(2);

        mocks.resetPcm.mockRejectedValue(new Error('ipc down again'));
        mocks.playheadFeed.rearmEpoch += 1;
        await driveTicksUntil(advanceTick, () => warn.mock.calls.length >= 3);
        expect(warn).toHaveBeenCalledTimes(3);
        expect(mocks.animationRegister).toHaveBeenCalledTimes(1);
    });
});
