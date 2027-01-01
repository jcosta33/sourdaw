import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { asBaseAudioContext, createMockAudioContext, createMockAudioNode } from '#/helpers/__tests__/audioContext.mock';
import { logger } from '#/infra/logger/appLogger';

import { createNativeMasterPcmRing } from '../../engineTransport/createNativeMasterPcmRing';
import { createMasterDisplayAnalysers, type MasterDisplayAnalysers } from '../createMasterDisplayAnalysers';

vi.mock('../../engineTransport/createNativeMasterPcmRing', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../engineTransport/createNativeMasterPcmRing')>();

    return { ...actual, createNativeMasterPcmRing: vi.fn(actual.createNativeMasterPcmRing) };
});

type AudioWorkletInstance = ReturnType<typeof createMockAudioNode<'audio-worklet'>>;

function at<T>(items: readonly T[], index: number): T {
    const item = items[index];
    if (item === undefined) {
        throw new Error(`Missing fixture entry at index ${String(index)}`);
    }
    return item;
}

function requireComposite(composite: MasterDisplayAnalysers | null): MasterDisplayAnalysers {
    if (!composite) {
        throw new Error('Expected composite master display analysers');
    }
    return composite;
}

function stubAudioWorkletConstructor(): {
    instances: AudioWorkletInstance[];
    names: string[];
    options: Array<AudioWorkletNodeOptions | undefined>;
} {
    const instances: AudioWorkletInstance[] = [];
    const names: string[] = [];
    const options: Array<AudioWorkletNodeOptions | undefined> = [];
    const Stub = vi.fn(function (_context: BaseAudioContext, name: string, opts?: AudioWorkletNodeOptions) {
        const node = createMockAudioNode('audio-worklet');
        instances.push(node);
        names.push(name);
        options.push(opts);
        return node;
    });
    vi.stubGlobal('AudioWorkletNode', Stub);
    return { instances, names, options };
}

function makeEngine(masterAvailable = true) {
    const context = createMockAudioContext();
    const masterMock = createMockAudioNode('analyser');
    const gains: Array<ReturnType<typeof createMockAudioNode<'gain'>>> = [];
    const analysers: Array<ReturnType<typeof createMockAudioNode<'analyser'>>> = [];
    const splitters: Array<ReturnType<typeof createMockAudioNode<'channel-splitter'>>> = [];
    context.createGain.mockImplementation(() => {
        const node = createMockAudioNode('gain');
        gains.push(node);
        return node;
    });
    context.createAnalyser.mockImplementation(() => {
        const node = createMockAudioNode('analyser');
        analysers.push(node);
        return node;
    });
    context.createChannelSplitter.mockImplementation(() => {
        const node = createMockAudioNode('channel-splitter');
        splitters.push(node);
        return node;
    });
    const engine = {
        context: asBaseAudioContext(context),
        masterAnalyser: masterMock,
        isAudioAvailable: () => masterAvailable,
    };
    return { context, masterMock, engine, gains, analysers, splitters };
}

describe('createMasterDisplayAnalysers', () => {
    beforeEach(() => {
        vi.mocked(createNativeMasterPcmRing).mockClear();
        stubAudioWorkletConstructor();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('builds real analysers with master FFT settings and sums Web Audio plus native worklet onto an inaudible bus', () => {
        const worklet = stubAudioWorkletConstructor();
        const { context, masterMock, engine, gains, analysers, splitters } = makeEngine();

        const composite = requireComposite(createMasterDisplayAnalysers(engine));

        // Analyser creation order: mono (0), spectrum (1), left (2), right (3).
        expect(analysers).toHaveLength(4);
        expect(composite.mono).toBe(at(analysers, 0));
        expect(composite.spectrum).toBe(at(analysers, 1));
        expect(composite.left).toBe(at(analysers, 2));
        expect(composite.right).toBe(at(analysers, 3));

        const mono = at(analysers, 0);
        const spectrum = at(analysers, 1);
        const left = at(analysers, 2);
        const right = at(analysers, 3);
        expect(mono.fftSize).toBe(256);
        expect(mono.smoothingTimeConstant).toBe(0.8);
        expect(spectrum.fftSize).toBe(4_096);
        expect(spectrum.smoothingTimeConstant).toBe(0.8);
        expect(left.fftSize).toBe(256);
        expect(left.smoothingTimeConstant).toBe(0.8);
        expect(right.fftSize).toBe(256);
        expect(right.smoothingTimeConstant).toBe(0.8);

        expect(worklet.names).toEqual(['native-master-feed-processor']);
        expect(at(worklet.options, 0)).toEqual({ numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
        const feedNode = at(worklet.instances, 0);
        expect(feedNode.port.postMessage).toHaveBeenCalledWith({ type: 'init', sab: composite.ring.sab });

        expect(gains).toHaveLength(2);
        const analysisBus = at(gains, 0);
        const displaySink = at(gains, 1);
        expect(composite.analysisBus).toBe(analysisBus);
        expect(analysisBus.gain.value).toBe(1);
        expect(analysisBus.channelCount).toBe(2);
        expect(analysisBus.channelCountMode).toBe('explicit');
        expect(displaySink.gain.value).toBe(0);

        const splitter = at(splitters, 0);
        expect(context.createChannelSplitter).toHaveBeenCalledWith(2);
        expect(masterMock.connectedTo).toEqual([analysisBus]);
        expect(feedNode.connectedTo).toEqual([analysisBus]);
        expect(analysisBus.connectedTo).toEqual([mono, spectrum, splitter]);
        expect(splitter.connect).toHaveBeenNthCalledWith(1, left, 0);
        expect(splitter.connect).toHaveBeenNthCalledWith(2, right, 1);
        expect(left.connectedTo).toEqual([displaySink]);
        expect(right.connectedTo).toEqual([displaySink]);
        expect(mono.connectedTo).toEqual([displaySink]);
        expect(spectrum.connectedTo).toEqual([displaySink]);
        expect(displaySink.connectedTo).toHaveLength(1);
        expect(displaySink.connectedTo[0]).toBe(context.destination);

        // Inaudible contract: no composite node connects straight to the destination or non-zero sink.
        expect(analysisBus.connectedTo).not.toContain(context.destination);
        expect(analysisBus.gain.value).not.toBe(0);
        expect(composite.left).not.toBe(composite.right);
    });

    it('dispose disconnects only the targeted analysis edge from masterAnalyser and closes the worklet port', () => {
        const worklet = stubAudioWorkletConstructor();
        const { masterMock, engine, gains } = makeEngine();
        const composite = requireComposite(createMasterDisplayAnalysers(engine));
        const analysisBus = at(gains, 0);

        composite.dispose();

        expect(masterMock.disconnect).toHaveBeenCalledExactlyOnceWith(analysisBus);
        expect(masterMock.disconnectedFrom).toEqual([analysisBus]);
        expect(at(worklet.instances, 0).disconnect).toHaveBeenCalled();
        expect(at(worklet.instances, 0).port.close).toHaveBeenCalledOnce();
    });

    it('returns null when audio is unavailable, SAB is missing, AudioWorkletNode is missing, or worklet construction throws', () => {
        const unavailable = makeEngine(false);
        expect(createMasterDisplayAnalysers(unavailable.engine)).toBeNull();
        expect(unavailable.masterMock.connectedTo).toHaveLength(0);

        const worklet = stubAudioWorkletConstructor();
        vi.stubGlobal('SharedArrayBuffer', undefined);
        expect(createMasterDisplayAnalysers(makeEngine().engine)).toBeNull();
        expect(worklet.instances).toHaveLength(0);

        vi.unstubAllGlobals();
        vi.stubGlobal('AudioWorkletNode', undefined);
        expect(createMasterDisplayAnalysers(makeEngine().engine)).toBeNull();

        const throwing = vi.fn(function () {
            throw new Error('NotSupportedError: module not registered');
        });
        vi.stubGlobal('AudioWorkletNode', throwing);
        const failed = makeEngine();
        expect(createMasterDisplayAnalysers(failed.engine)).toBeNull();
        expect(failed.masterMock.connectedTo).toHaveLength(0);
        expect(failed.context.createAnalyser).not.toHaveBeenCalled();
    });

    it('allocates no PCM ring when worklet construction fails', () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const throwing = vi.fn(function () {
            throw new Error('NotSupportedError: module not registered');
        });
        vi.stubGlobal('AudioWorkletNode', throwing);
        const { masterMock, engine } = makeEngine();

        const result = createMasterDisplayAnalysers(engine);

        expect(result).toBeNull();
        expect(vi.mocked(createNativeMasterPcmRing)).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(masterMock.connectedTo).toHaveLength(0);
    });

    it('closes the worklet port when ring init postMessage fails', () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const nodes: AudioWorkletInstance[] = [];
        const Stub = vi.fn(function () {
            const node = createMockAudioNode('audio-worklet');
            node.port.postMessage.mockImplementation(() => {
                throw new Error('port gone');
            });
            nodes.push(node);
            return node;
        });
        vi.stubGlobal('AudioWorkletNode', Stub);
        const { context, masterMock, engine } = makeEngine();

        const result = createMasterDisplayAnalysers(engine);

        expect(result).toBeNull();
        expect(nodes).toHaveLength(1);
        expect(at(nodes, 0).port.close).toHaveBeenCalledTimes(1);
        expect(masterMock.connectedTo).toHaveLength(0);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(context.createAnalyser).not.toHaveBeenCalled();
    });
});
