import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type MasterDisplayAnalysers } from '../../../repositories/webAudioEngine/createMasterDisplayAnalysers';

const mocks = vi.hoisted(() => ({
    readAudioEngine: vi.fn(),
    createComposite: vi.fn(),
    animationRegister: vi.fn(),
    playheadFeed: { running: false, epoch: 1, rearmEpoch: 0 },
    liveSession: { audibleCarrier: false, carriedStripIds: new Set<string>() },
}));

vi.mock('../readAudioEngine', () => ({ readAudioEngine: mocks.readAudioEngine }));
vi.mock('../../../repositories/webAudioEngine/createMasterDisplayAnalysers', () => ({
    createMasterDisplayAnalysers: mocks.createComposite,
}));
vi.mock('../../livePlayback/nativeEnginePlayheadFeedState', () => ({
    nativeEnginePlayheadFeed: mocks.playheadFeed,
}));
vi.mock('../../livePlayback/nativeLiveGraphSessionState', () => ({
    nativeLiveGraphSession: mocks.liveSession,
}));
vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: { register: mocks.animationRegister, unregister: vi.fn() },
}));

function makeEngine() {
    const context = new AudioContext();
    return { context, masterSpectrumAnalyser: context.createAnalyser() };
}

function makeComposite(context: AudioContext): MasterDisplayAnalysers {
    return {
        context,
        analysisBus: context.createGain(),
        mono: context.createAnalyser(),
        spectrum: context.createAnalyser(),
        left: context.createAnalyser(),
        right: context.createAnalyser(),
        ring: { sab: new SharedArrayBuffer(16), write: vi.fn(), flush: vi.fn() },
        dispose: vi.fn(),
    };
}

async function loadSubjects() {
    const [predicate, getter] = await Promise.all([
        import('../isMasterSpectrumWholeMix'),
        import('../getMasterSpectrumAnalyser'),
    ]);
    return {
        isMasterSpectrumWholeMix: predicate.isMasterSpectrumWholeMix,
        getMasterSpectrumAnalyser: getter.getMasterSpectrumAnalyser,
    };
}

function carryNatively(): void {
    mocks.liveSession.carriedStripIds = new Set(['audio-1']);
}

function activateFeed(): void {
    mocks.liveSession.audibleCarrier = true;
    mocks.playheadFeed.running = true;
}

describe('isMasterSpectrumWholeMix', () => {
    beforeEach(() => {
        vi.resetModules();
        mocks.readAudioEngine.mockReset();
        mocks.createComposite.mockReset();
        mocks.animationRegister.mockReset();
        mocks.playheadFeed.running = false;
        mocks.liveSession.audibleCarrier = false;
        mocks.liveSession.carriedStripIds = new Set();
    });

    afterEach(() => {
        vi.resetModules();
    });

    it('is true while native carries no track, whether or not its feed is active', async () => {
        const { isMasterSpectrumWholeMix } = await loadSubjects();

        expect(isMasterSpectrumWholeMix()).toBe(true);
        activateFeed();
        expect(isMasterSpectrumWholeMix()).toBe(true);
    });

    it.each([
        { name: 'before the carrier is audible', audibleCarrier: false, running: true },
        { name: 'before the playhead feed runs', audibleCarrier: true, running: false },
    ])('is false while native carries a track $name', async ({ audibleCarrier, running }) => {
        carryNatively();
        mocks.liveSession.audibleCarrier = audibleCarrier;
        mocks.playheadFeed.running = running;
        const { isMasterSpectrumWholeMix } = await loadSubjects();

        expect(isMasterSpectrumWholeMix()).toBe(false);
    });

    it('is true once the feed is active, before any composite exists, and creates and starts nothing', async () => {
        carryNatively();
        activateFeed();
        const { isMasterSpectrumWholeMix } = await loadSubjects();

        expect(isMasterSpectrumWholeMix()).toBe(true);
        expect(mocks.createComposite).not.toHaveBeenCalled();
        expect(mocks.animationRegister).not.toHaveBeenCalled();
    });

    it('stays true when the getter then serves the composite', async () => {
        const engine = makeEngine();
        const composite = makeComposite(engine.context);
        mocks.readAudioEngine.mockReturnValue(engine);
        mocks.createComposite.mockReturnValue(composite);
        carryNatively();
        activateFeed();
        const { isMasterSpectrumWholeMix, getMasterSpectrumAnalyser } = await loadSubjects();

        expect(getMasterSpectrumAnalyser()).toBe(composite.spectrum);
        expect(isMasterSpectrumWholeMix()).toBe(true);
    });

    it('is false once the composite cannot be made for this context, and true again on a new one', async () => {
        const engine = makeEngine();
        mocks.readAudioEngine.mockReturnValue(engine);
        mocks.createComposite.mockReturnValue(null);
        carryNatively();
        activateFeed();
        const { isMasterSpectrumWholeMix, getMasterSpectrumAnalyser } = await loadSubjects();

        expect(getMasterSpectrumAnalyser()).toBe(engine.masterSpectrumAnalyser);
        expect(isMasterSpectrumWholeMix()).toBe(false);
        expect(mocks.createComposite).toHaveBeenCalledTimes(1);

        mocks.readAudioEngine.mockReturnValue(makeEngine());

        expect(isMasterSpectrumWholeMix()).toBe(true);
    });
});
