import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import {
    rememberClapAuxReturnWitness,
    resetClapAuxReturnWitnesses,
    restoreClapAuxReturnFromProject,
} from '#/modules/Routing/useCases';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { setAudioDeviceRuntimeSink } from '../../../engine/audioDeviceRuntimeSink';
import { type EngineTransportPosition, type NativeTunerReading } from '../../../models/EngineTransportPosition';
import { getEngineTransportPosition } from '../../../repositories/engineTransport/getEngineTransportPosition';
import { nativeClapAuxReturnStatusStore } from '../../../stores/nativeClapAuxReturnStatusStore';
import { armNativeLiveAutomationWriter } from '../armNativeLiveAutomationWriter';
import { disarmNativeLiveAutomationWriter } from '../disarmNativeLiveAutomationWriter';
import {
    nativeEnginePlayheadFeed,
    pollNativeEnginePlayheadOnce,
    NATIVE_ENGINE_PLAYHEAD_FEED_ID,
} from '../nativeEnginePlayheadFeedState';
import { nativeLiveAutomationWriter } from '../nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from '../nativeLiveMidiWriterState';
import { publishNativeFermenterTelemetry } from '../publishNativeFermenterTelemetry';
import { pumpNativeLiveAutomationWriter } from '../pumpNativeLiveAutomationWriter';
import { pumpNativeLiveMidiWriter } from '../pumpNativeLiveMidiWriter';
import { readNativeEnginePlayheadSeconds } from '../readNativeEnginePlayheadSeconds';
import { rearmNativeLiveAutomationWriterInPlace } from '../rearmNativeLiveAutomationWriterInPlace';
import { rearmNativeLiveMidiWriterInPlace } from '../rearmNativeLiveMidiWriterInPlace';
import { requestNativeLiveAutomationWriterRearm } from '../requestNativeLiveAutomationWriterRearm';
import { startNativeEnginePlayheadFeed } from '../startNativeEnginePlayheadFeed';
import { stopNativeEnginePlayheadFeed } from '../stopNativeEnginePlayheadFeed';

vi.mock('../../../repositories/engineTransport/getEngineTransportPosition', () => ({
    getEngineTransportPosition: vi.fn(),
}));
vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: { register: vi.fn(), unregister: vi.fn() },
}));
vi.mock('../pumpNativeLiveAutomationWriter', () => ({
    pumpNativeLiveAutomationWriter: vi.fn(),
}));
vi.mock('../rearmNativeLiveAutomationWriterInPlace', () => ({
    rearmNativeLiveAutomationWriterInPlace: vi.fn(),
}));
vi.mock('../pumpNativeLiveMidiWriter', () => ({
    pumpNativeLiveMidiWriter: vi.fn<typeof pumpNativeLiveMidiWriter>(),
}));
vi.mock('../rearmNativeLiveMidiWriterInPlace', () => ({
    rearmNativeLiveMidiWriterInPlace: vi.fn<typeof rearmNativeLiveMidiWriterInPlace>(),
}));
vi.mock('../publishNativeFermenterTelemetry', () => ({
    publishNativeFermenterTelemetry: vi.fn(),
}));

const rollingAt = (positionSeconds: number) => ({
    running: true,
    playing: true,
    positionSeconds,
    playheadFrame: positionSeconds * 48_000,
    loopWraps: 0,
    batchesApplied: 0,
    tempo: 120,
    timeSigNum: 4,
    timeSigDenom: 4,
    masterPeak: 0.5,
    stripPeaks: {},
    tunerTelemetry: {},
});

/** An A4 heard two cents flat, as the poll's payload carries it. */
const TUNER_READING: NativeTunerReading = {
    active: true,
    frequency: 439.5,
    cents: -2,
    confidence: 0.9,
    noteIndex: 9,
    octave: 4,
    midiNote: 69,
};

const updateNativeTunerTelemetry = vi.fn();
const RETURN_INCARNATION = '12345678-1234-4234-8234-123456789abc:3';
const returnRoute = {
    sourceTrackId: 'keys',
    deviceId: 'instrument',
    pluginId: 'clap-harness',
    direction: 'output',
    busId: 'return',
    portId: 12,
} as const;

function admitReturnForPoll(layoutWitness = '57') {
    trackStore.set({
        tracks: [
            {
                ...createTrack({ id: 'keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true }),
                devices: [
                    {
                        id: 'instrument',
                        name: 'Harness',
                        type: 'external-plugin',
                        bypassed: false,
                        parameterValues: {},
                        externalPluginId: 'clap-harness',
                        externalInstanceId: 'loaded',
                    },
                ],
            },
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    const sibling = { ...returnRoute, busId: 'return-b', portId: 81 };
    restoreClapAuxReturnFromProject([returnRoute, sibling]);
    const witness = { instanceId: 'loaded', layoutWitness, name: 'Return' };
    const admission = { engineIncarnation: RETURN_INCARNATION, batchesApplied: 8, connectedBatch: 6 };
    rememberClapAuxReturnWitness(returnRoute, witness);
    rememberClapAuxReturnWitness(sibling, witness);
    nativeClapAuxReturnStatusStore.set({
        return: { route: returnRoute, active: true, reason: null, witness, admission },
        'return-b': {
            route: sibling,
            active: true,
            reason: null,
            witness,
            admission: { ...admission, connectedBatch: 7 },
        },
    });
}

function sessionCarries(input: {
    audible: boolean;
    carried: readonly string[];
    chains: Record<string, readonly string[]>;
}): void {
    nativeLiveGraphSession.audibleCarrier = input.audible;
    nativeLiveGraphSession.carriedStripIds = new Set(input.carried);
    nativeLiveGraphSession.nativeChainByStripId = new Map(Object.entries(input.chains));
}

describe('the native engine playhead feed', () => {
    beforeEach(() => {
        disarmNativeLiveAutomationWriter();
        stopNativeEnginePlayheadFeed();
        nativeEnginePlayheadFeed.inFlightEpoch = null;
        nativeLiveGraphSession.audibleCarrier = true;
        nativeLiveGraphSession.programmeCarrier = false;
        nativeLiveGraphSession.auditionOwner = null;
        nativeLiveGraphSession.auditionOutputSuppressed = false;
        vi.mocked(animationScheduler.register).mockClear();
        vi.mocked(animationScheduler.unregister).mockClear();
        vi.mocked(getEngineTransportPosition).mockReset();
        vi.mocked(pumpNativeLiveAutomationWriter).mockClear();
        nativeLiveGraphSession.preparedLoopHold = false;
        vi.mocked(rearmNativeLiveAutomationWriterInPlace).mockReset();
        vi.mocked(rearmNativeLiveMidiWriterInPlace).mockReset();
        vi.mocked(pumpNativeLiveMidiWriter).mockReset();
        nativeLiveMidiWriter.pendingRearm = false;
        nativeLiveAutomationWriter.pendingRearm = null;
        nativeLiveAutomationWriter.pass = null;
        nativeLiveGraphSession.loopRegion = null;
        nativeLiveGraphSession.loopEnabled = false;
        updateNativeTunerTelemetry.mockReset();
        vi.mocked(publishNativeFermenterTelemetry).mockClear();
        setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), updateNativeTunerTelemetry });
        sessionCarries({ audible: true, carried: [], chains: {} });
    });

    afterEach(() => {
        nativeLiveGraphSession.preparedLoopHold = false;
        disarmNativeLiveAutomationWriter();
        restoreClapAuxReturnFromProject(null);
        nativeClapAuxReturnStatusStore.set({});
        resetClapAuxReturnWitnesses();
        trackStore.set(null);
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        sessionCarries({ audible: false, carried: [], chains: {} });
    });

    /** The arm a stop-and-play or a locate takes, with nothing to project. */
    function armAnEmptyPass(): void {
        armNativeLiveAutomationWriter({
            stripTracks: [],
            sampleRate: 48_000,
            programmeEndSeconds: 8,
            positionSeconds: 0,
            provenAfterBatch: null,
        });
    }

    it('polls on the animation frame rather than on a timer of its own', () => {
        startNativeEnginePlayheadFeed();

        expect(animationScheduler.register).toHaveBeenCalledWith(
            NATIVE_ENGINE_PLAYHEAD_FEED_ID,
            pollNativeEnginePlayheadOnce
        );
    });

    it('keeps telemetry while a prepared loop holds both native writer pumps', async () => {
        sessionCarries({ audible: true, carried: ['track-1'], chains: { 'track-1': ['d-tuner'] } });
        nativeLiveGraphSession.preparedLoopHold = true;
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...rollingAt(3.25),
            tunerTelemetry: { 'd-tuner': TUNER_READING },
        });
        startNativeEnginePlayheadFeed();
        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(updateNativeTunerTelemetry).toHaveBeenCalled());
        expect(nativeEnginePlayheadFeed.reading?.positionSeconds).toBe(3.25);
        expect(pumpNativeLiveAutomationWriter).not.toHaveBeenCalled();
        expect(pumpNativeLiveMidiWriter).not.toHaveBeenCalled();
        nativeLiveGraphSession.preparedLoopHold = false;
        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(pumpNativeLiveMidiWriter).toHaveBeenCalled());
        expect(pumpNativeLiveAutomationWriter).toHaveBeenCalled();
    });

    it('reports an invalidated CLAP return while continuing the current position feed', async () => {
        admitReturnForPoll();
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...rollingAt(3.25),
            batchesApplied: 8,
            engineIncarnation: RETURN_INCARNATION,
            clapAuxReturnReadiness: { return: 'activation-invalidated', 'return-b': 'ready' },
        });
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.reading?.positionSeconds).toBe(3.25));

        expect(nativeClapAuxReturnStatusStore.value?.return).toMatchObject({
            route: returnRoute,
            active: false,
            reason: expect.stringContaining('Select an available output while stopped'),
        });
        expect(nativeClapAuxReturnStatusStore.value?.['return-b']?.active).toBe(true);
        expect(pumpNativeLiveAutomationWriter).toHaveBeenCalled();
    });

    it.each([
        'prior incarnation',
        'prior callback',
        'replacement admission',
        'project replacement',
        'new output witness',
        'ended feed',
    ])('ignores invalidation from a %s while a successor stays active', async (stale) => {
        admitReturnForPoll();
        const polled = Promise.withResolvers<EngineTransportPosition>();
        vi.mocked(getEngineTransportPosition).mockReturnValueOnce(polled.promise);
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        if (stale === 'replacement admission') {
            admitReturnForPoll('58');
        } else if (stale === 'project replacement') {
            restoreClapAuxReturnFromProject({ ...returnRoute, busId: 'another-return' });
        } else if (stale === 'new output witness') {
            rememberClapAuxReturnWitness(returnRoute, {
                instanceId: 'loaded',
                layoutWitness: '57',
                name: 'Fresh Return',
            });
        } else if (stale === 'ended feed') {
            stopNativeEnginePlayheadFeed();
            startNativeEnginePlayheadFeed();
        }
        polled.resolve({
            ...rollingAt(3.25),
            batchesApplied: stale === 'prior callback' ? 7 : 8,
            engineIncarnation:
                stale === 'prior incarnation' ? '12345678-1234-4234-8234-123456789abc:2' : RETURN_INCARNATION,
            clapAuxReturnReadiness: { return: 'activation-invalidated', 'return-b': 'ready' },
        });
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.inFlightEpoch).toBeNull());

        expect(nativeClapAuxReturnStatusStore.value?.return).toMatchObject({
            route: returnRoute,
            active: true,
            reason: null,
            witness: { layoutWitness: stale === 'replacement admission' ? '58' : '57' },
        });
    });

    it('starts once however many times it is started', () => {
        startNativeEnginePlayheadFeed();
        startNativeEnginePlayheadFeed();

        expect(animationScheduler.register).toHaveBeenCalledTimes(1);
    });

    it('reports the position the engine last rendered to', async () => {
        vi.mocked(getEngineTransportPosition).mockResolvedValue(rollingAt(3.25));
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.reading).not.toBeNull());

        expect(readNativeEnginePlayheadSeconds()).toBe(3.25);
    });

    it('drives the automation writer from a settled rolling poll, stamped with the writer epoch the poll captured', async () => {
        // The progress tick is the writer's only steady-state clock: nothing
        // else sends the curve after an arm's own first window.
        let settle = (_reading: ReturnType<typeof rollingAt>): void => undefined;
        const polled = new Promise<ReturnType<typeof rollingAt>>((resolve) => {
            settle = resolve;
        });
        vi.mocked(getEngineTransportPosition).mockReturnValueOnce(polled);
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        const capturedAtPoll = nativeLiveAutomationWriter.epoch;
        // A re-arm lands behind the poll: the reading about to settle belongs
        // to the pass that asked for it, not the one that replaced it.
        nativeLiveAutomationWriter.epoch += 1;

        settle({ ...rollingAt(3.25), loopWraps: 2, batchesApplied: 7 });
        await vi.waitFor(() => expect(vi.mocked(pumpNativeLiveAutomationWriter)).toHaveBeenCalled());

        expect(vi.mocked(pumpNativeLiveAutomationWriter)).toHaveBeenCalledWith({
            positionSeconds: 3.25,
            loopWraps: 2,
            batchesApplied: 7,
            writerEpoch: capturedAtPoll,
        });
    });

    // A plugin the engine took mid-roll is spliced into its chain by a route
    // the pump itself reaches, so the splice states the re-read instead of
    // taking it (#3568). This is where it is taken: on the reading, whose
    // engine position is fresher than anything the splice could have supplied,
    // and before the pump that would otherwise send a pass projected against a
    // chain that had no body for that plugin.
    it('takes the re-read the pass owes before pumping, and pumps the pass it produced', async () => {
        vi.mocked(getEngineTransportPosition).mockResolvedValue(rollingAt(3.25));
        vi.mocked(rearmNativeLiveAutomationWriterInPlace).mockImplementation(() => {
            nativeLiveAutomationWriter.pendingRearm = null;
            nativeLiveAutomationWriter.epoch += 1;
        });
        nativeLiveAutomationWriter.pendingRearm = { provenAfterBatch: 42 };
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(vi.mocked(pumpNativeLiveAutomationWriter)).toHaveBeenCalled());

        expect(vi.mocked(rearmNativeLiveAutomationWriterInPlace)).toHaveBeenCalledWith({
            provenAfterBatch: 42,
            positionSeconds: 3.25,
        });
        // The pump must send the pass the re-arm just produced. Stamped with
        // the epoch captured before it, every write it sends would be discarded
        // as belonging to a pass that had ended.
        expect(vi.mocked(pumpNativeLiveAutomationWriter).mock.calls[0]?.[0].writerEpoch).toBe(
            nativeLiveAutomationWriter.epoch
        );
    });

    it('bumps rearmEpoch on taken writer rearms while the running feed epoch stays unchanged', async () => {
        vi.mocked(getEngineTransportPosition).mockResolvedValue(rollingAt(3.25));
        vi.mocked(rearmNativeLiveAutomationWriterInPlace).mockImplementation(() => {
            nativeLiveAutomationWriter.pendingRearm = null;
        });
        vi.mocked(rearmNativeLiveMidiWriterInPlace).mockImplementation(() => {
            nativeLiveMidiWriter.pendingRearm = false;
            nativeLiveMidiWriter.loopBatchInFlight = false;
            return Promise.resolve();
        });
        nativeLiveMidiWriter.loopBatchInFlight = false;
        startNativeEnginePlayheadFeed();
        const feedEpoch = nativeEnginePlayheadFeed.epoch;
        const rearmBefore = nativeEnginePlayheadFeed.rearmEpoch;

        // A plain poll without pending rearm does not advance the discontinuity counter.
        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(pumpNativeLiveAutomationWriter).toHaveBeenCalled());
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.inFlightEpoch).toBeNull());
        expect(nativeEnginePlayheadFeed.rearmEpoch).toBe(rearmBefore);

        nativeLiveAutomationWriter.pendingRearm = { provenAfterBatch: 42 };
        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.rearmEpoch).toBe(rearmBefore + 1));
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.inFlightEpoch).toBeNull());

        nativeLiveMidiWriter.pendingRearm = true;
        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.rearmEpoch).toBe(rearmBefore + 2));
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.inFlightEpoch).toBeNull());

        expect(nativeEnginePlayheadFeed.running).toBe(true);
        expect(nativeEnginePlayheadFeed.epoch).toBe(feedEpoch);
    });

    it('re-arms the MIDI pass from where the engine stands', async () => {
        vi.mocked(getEngineTransportPosition).mockResolvedValue(rollingAt(3.25));
        nativeLiveMidiWriter.pendingRearm = true;
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(vi.mocked(pumpNativeLiveMidiWriter)).toHaveBeenCalled());

        expect(vi.mocked(rearmNativeLiveMidiWriterInPlace)).toHaveBeenCalledWith({
            positionSeconds: 3.25,
            loopWraps: 0,
        });
        nativeLiveMidiWriter.pendingRearm = false;
    });

    it('drops a re-read request that a newer arm already answered', async () => {
        vi.mocked(getEngineTransportPosition).mockResolvedValue(rollingAt(3.25));
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        // Between the poll and its answer, a locate re-armed the writer. That
        // arm read the same chain from a position the musician is nearer to, so
        // re-reading again here would throw away a newer pass for an older one.
        nativeLiveAutomationWriter.pendingRearm = { provenAfterBatch: 42 };
        nativeLiveAutomationWriter.epoch += 1;
        await vi.waitFor(() => expect(vi.mocked(pumpNativeLiveAutomationWriter)).toHaveBeenCalled());

        expect(vi.mocked(rearmNativeLiveAutomationWriterInPlace)).not.toHaveBeenCalled();
    });

    /*
     * A re-read is owed by one pass, and the fence it names dates a batch
     * against the engine world that pass ran in. Left standing past the end of
     * that pass, the next session's very first reading takes it — re-arming
     * against a count the new engine scheduler has never reached, which
     * withholds every write until it does.
     */
    it('takes no re-read the pass that owed it did not outlive', async () => {
        vi.mocked(getEngineTransportPosition).mockResolvedValue(rollingAt(3.25));
        armAnEmptyPass();
        requestNativeLiveAutomationWriterRearm({ provenAfterBatch: 42 });
        // The transport stops before the reading that would have taken it.
        disarmNativeLiveAutomationWriter();
        vi.mocked(pumpNativeLiveAutomationWriter).mockClear();
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(vi.mocked(pumpNativeLiveAutomationWriter)).toHaveBeenCalled());

        expect(vi.mocked(rearmNativeLiveAutomationWriterInPlace)).not.toHaveBeenCalled();
    });

    // An arm re-projects the whole world, so it has already answered whatever
    // the request was about; taking it again would throw the arm's own pass
    // away one reading after it opened.
    it('takes no re-read a fresh arm has already answered', async () => {
        vi.mocked(getEngineTransportPosition).mockResolvedValue(rollingAt(3.25));
        armAnEmptyPass();
        requestNativeLiveAutomationWriterRearm({ provenAfterBatch: 42 });
        // A locate lands before the next reading does.
        armAnEmptyPass();
        vi.mocked(pumpNativeLiveAutomationWriter).mockClear();
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(vi.mocked(pumpNativeLiveAutomationWriter)).toHaveBeenCalled());

        expect(vi.mocked(rearmNativeLiveAutomationWriterInPlace)).not.toHaveBeenCalled();
    });

    it('does not stack a second request behind an unanswered one', () => {
        vi.mocked(getEngineTransportPosition).mockReturnValue(new Promise(() => undefined));
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        pollNativeEnginePlayheadOnce();

        // A frame that outlasts the round trip must not queue a reading that
        // will already be superseded when it lands.
        expect(getEngineTransportPosition).toHaveBeenCalledTimes(1);
    });

    it('gives a restarted feed neither the previous run’s reading nor its in-flight slot', async () => {
        let answerTheStalePoll = (): void => undefined;
        const stalePoll = new Promise<ReturnType<typeof rollingAt>>((resolve) => {
            answerTheStalePoll = () => {
                resolve(rollingAt(9));
            };
        });
        vi.mocked(getEngineTransportPosition).mockReturnValueOnce(stalePoll);

        startNativeEnginePlayheadFeed();
        pollNativeEnginePlayheadOnce();
        stopNativeEnginePlayheadFeed();
        startNativeEnginePlayheadFeed();

        // The stop and the restart both happened inside the first round trip.
        // Its answer belongs to the run that asked for it, which is over.
        answerTheStalePoll();
        await stalePoll;
        expect(nativeEnginePlayheadFeed.reading).toBeNull();
        expect(readNativeEnginePlayheadSeconds()).toBeNull();

        // And the new run's first frame must reach the engine: an in-flight
        // slot the previous run left claimed would swallow it silently.
        vi.mocked(getEngineTransportPosition).mockResolvedValue(rollingAt(1.5));
        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.reading).not.toBeNull());

        expect(getEngineTransportPosition).toHaveBeenCalledTimes(2);
        expect(readNativeEnginePlayheadSeconds()).toBe(1.5);
    });

    it('does not let a stale settlement release the claim a newer run already holds', async () => {
        const deferred = () => {
            let settle = (_reading: ReturnType<typeof rollingAt>): void => undefined;
            const promise = new Promise<ReturnType<typeof rollingAt>>((resolve) => {
                settle = resolve;
            });
            return { promise, settle: (reading: ReturnType<typeof rollingAt>) => settle(reading) };
        };
        const stale = deferred();
        const current = deferred();
        vi.mocked(getEngineTransportPosition)
            .mockReturnValueOnce(stale.promise)
            .mockReturnValueOnce(current.promise)
            // Any further request is a real promise, so a third poll shows up
            // as a call count rather than as a crash on an undefined result.
            .mockResolvedValue(rollingAt(99));

        startNativeEnginePlayheadFeed();
        pollNativeEnginePlayheadOnce();
        stopNativeEnginePlayheadFeed();
        startNativeEnginePlayheadFeed();
        // The new run's request is already out when the old one answers, which
        // is the ordering an unconditional release gets wrong.
        pollNativeEnginePlayheadOnce();

        stale.settle(rollingAt(9));
        // A macrotask, not `await stale.promise`: the stale chain's own
        // `finally` is queued behind its `then`, so a microtask that only
        // awaits the base promise runs before the release this asserts about.
        await new Promise((resolve) => setTimeout(resolve, 0));

        // Releasing the slot here would release a claim this run still holds,
        // and the next frame would stack a second request behind its own.
        pollNativeEnginePlayheadOnce();
        expect(getEngineTransportPosition).toHaveBeenCalledTimes(2);

        current.settle(rollingAt(1.5));
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.reading).not.toBeNull());
        expect(readNativeEnginePlayheadSeconds()).toBe(1.5);
    });

    it('refuses to answer while the session is not the audible carrier', async () => {
        vi.mocked(getEngineTransportPosition).mockResolvedValue(rollingAt(3.25));
        startNativeEnginePlayheadFeed();
        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.reading).not.toBeNull());

        nativeLiveGraphSession.audibleCarrier = false;

        // The engine is running and rolling, but it is not what a musician
        // hears; a cursor drawn from it would leave the mix.
        expect(readNativeEnginePlayheadSeconds()).toBeNull();
    });

    it('keeps the full programme clock while A/B suppresses output and while Stop restores it', async () => {
        vi.mocked(getEngineTransportPosition).mockResolvedValue(rollingAt(3.25));
        startNativeEnginePlayheadFeed();
        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.reading).not.toBeNull());
        nativeLiveGraphSession.audibleCarrier = false;
        nativeLiveGraphSession.programmeCarrier = true;
        nativeLiveGraphSession.auditionOwner = Symbol('audition');
        expect(readNativeEnginePlayheadSeconds()).toBe(3.25);
        nativeLiveGraphSession.auditionOwner = null;
        nativeLiveGraphSession.auditionOutputSuppressed = true;
        expect(readNativeEnginePlayheadSeconds()).toBe(3.25);
        nativeLiveGraphSession.programmeCarrier = false;
        expect(readNativeEnginePlayheadSeconds()).toBeNull();
    });

    it('refuses to answer for an engine that is parked', async () => {
        vi.mocked(getEngineTransportPosition).mockResolvedValue({ ...rollingAt(3.25), playing: false });
        startNativeEnginePlayheadFeed();
        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.reading).not.toBeNull());

        expect(readNativeEnginePlayheadSeconds()).toBeNull();
    });

    it('forgets the last reading when it stops, and unregisters the frame callback', async () => {
        vi.mocked(getEngineTransportPosition).mockResolvedValue(rollingAt(3.25));
        startNativeEnginePlayheadFeed();
        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.reading).not.toBeNull());

        stopNativeEnginePlayheadFeed();

        expect(animationScheduler.unregister).toHaveBeenCalledWith(NATIVE_ENGINE_PLAYHEAD_FEED_ID);
        expect(readNativeEnginePlayheadSeconds()).toBeNull();
    });

    // The reading the panel's needle is painted from rides this poll: a native
    // body has no port to post a detection over, so the frame that reads the
    // playhead is the frame that reads what the tuner heard.
    it('publishes the tuner reading of a device on a carried strip, projected with its note name', async () => {
        sessionCarries({ audible: true, carried: ['track-1'], chains: { 'track-1': ['d-tuner'] } });
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...rollingAt(3.25),
            tunerTelemetry: { 'd-tuner': TUNER_READING },
        });
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(updateNativeTunerTelemetry).toHaveBeenCalled());

        expect(updateNativeTunerTelemetry).toHaveBeenCalledWith('d-tuner', {
            active: true,
            frequency: 439.5,
            cents: -2,
            confidence: 0.9,
            noteIndex: 9,
            octave: 4,
            midiNote: 69,
            noteName: 'A',
            polyStrings: [],
        });
    });

    // The payload is keyed for every scoring device the engine holds, carried
    // or not, exactly as the strip peaks are; the poll is where that map is
    // narrowed to what this session is the analyser of.
    it('publishes no tuner reading for a device no carried chain reports', async () => {
        sessionCarries({ audible: true, carried: ['track-1'], chains: { 'track-1': ['d-eq'] } });
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...rollingAt(3.25),
            tunerTelemetry: { 'd-tuner': TUNER_READING },
        });
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.reading).not.toBeNull());

        expect(updateNativeTunerTelemetry).not.toHaveBeenCalled();
    });

    it('publishes no tuner reading while the session is shadowed', async () => {
        sessionCarries({ audible: false, carried: ['track-1'], chains: { 'track-1': ['d-tuner'] } });
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...rollingAt(3.25),
            tunerTelemetry: { 'd-tuner': TUNER_READING },
        });
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(nativeEnginePlayheadFeed.reading).not.toBeNull());

        expect(updateNativeTunerTelemetry).not.toHaveBeenCalled();
    });

    // A tuner goes on analysing with the transport parked — a player checking
    // a string against the generator is doing exactly that — so the publish
    // sits ahead of the poll's stopped-transport return. Behind it, the needle
    // would freeze on the last rolling frame.
    it('publishes the tuner reading of a parked engine, which the rest of the poll returns before', async () => {
        sessionCarries({ audible: true, carried: ['track-1'], chains: { 'track-1': ['d-tuner'] } });
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...rollingAt(3.25),
            playing: false,
            tunerTelemetry: { 'd-tuner': TUNER_READING },
        });
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(updateNativeTunerTelemetry).toHaveBeenCalled());

        expect(updateNativeTunerTelemetry).toHaveBeenCalledWith('d-tuner', expect.objectContaining({ active: true }));
        expect(vi.mocked(pumpNativeLiveAutomationWriter)).not.toHaveBeenCalled();
    });

    it('forwards the parked engine reading to the Fermenter telemetry publisher before the playing return', async () => {
        const reading: EngineTransportPosition = {
            ...rollingAt(3.25),
            playing: false,
            fermenterTelemetry: {
                'd-fermenter': {
                    activeVoices: 0,
                    peakL: 0,
                    peakR: 0,
                    scope: Array.from({ length: 128 }, () => 0),
                },
            },
        };
        vi.mocked(getEngineTransportPosition).mockResolvedValue(reading);
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(publishNativeFermenterTelemetry).toHaveBeenCalledWith(reading));
    });
});
