import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

// ── Hoisted mocks for module-level collaborators ────────────────────────────
const loadOnnxSession = vi.hoisted(() =>
    vi.fn<(input: { modelId: string; modelDataPort: MessagePort }) => Promise<void>>()
);
const runKokoroTts = vi.hoisted(() =>
    vi.fn<
        (input: { requestId: string; inputIds: bigint[]; style: Float32Array; speed: number }) => Promise<{
            type: 'tts-result';
            requestId: string;
            audio: Float32Array;
            samplingRate: number;
        }>
    >()
);
const readVerifiedModel = vi.hoisted(() => vi.fn<() => Promise<MessagePort | null>>());
type ReadRenderCacheInput = Parameters<typeof import('../../repositories/readRenderCache').readRenderCache>[0];
const readRenderCache = vi.hoisted(() => vi.fn<(input: ReadRenderCacheInput) => Promise<Float32Array | null>>());
const writeRenderCache = vi.hoisted(() => vi.fn<() => Promise<void>>());
const getStorageStatus = vi.fn();
type ComputeRenderCacheKeyCall = Parameters<
    typeof import('../../repositories/computeRenderCacheKey').computeRenderCacheKey
>[0];
const computeRenderCacheKey = vi.hoisted(() => vi.fn<(input: ComputeRenderCacheKeyCall) => Promise<string>>());
const textToKokoroInputIds = vi.hoisted(() => vi.fn());
const resampleTo44100 = vi.hoisted(() =>
    vi.fn<(input: { audio: Float32Array; fromSampleRate: number }) => Promise<Float32Array>>()
);
const applyFades = vi.hoisted(() => vi.fn());
const sha256ArrayBuffer = vi.hoisted(() => vi.fn<() => Promise<string>>());
const releaseGate = vi.hoisted(() => ({ kokoro: true }));
const cancelOnnxRequest = vi.hoisted(() => vi.fn());
const cancelTfjsRequest = vi.hoisted(() => vi.fn());

type Deferred<TValue> = {
    promise: Promise<TValue>;
    resolve: (value: TValue) => void;
};

function deferred<TValue>(): Deferred<TValue> {
    let resolveDeferred: (value: TValue) => void = () => undefined;
    const promise = new Promise<TValue>((resolve) => {
        resolveDeferred = resolve;
    });
    return { promise, resolve: resolveDeferred };
}

vi.mock('#/infra/release/modelReleaseAdmission', () => ({ MODEL_RELEASE_ADMISSION: releaseGate }));

vi.mock('../../repositories/inferenceWorkerBridge', () => ({
    inferenceWorkerBridge: { loadOnnxSession, runKokoroTts, cancelOnnxRequest, cancelTfjsRequest },
}));

vi.mock('../../repositories/computeRenderCacheKey', () => ({ computeRenderCacheKey }));
vi.mock('../../repositories/readVerifiedModel', () => ({ readVerifiedModel }));
vi.mock('../../repositories/readRenderCache', () => ({ readRenderCache }));
vi.mock('../../repositories/writeRenderCache', () => ({ writeRenderCache }));
vi.mock('../../repositories/sha256ArrayBuffer', () => ({ sha256ArrayBuffer }));
vi.mock('../../services/kokoroTokenizer', () => ({ textToKokoroInputIds }));
vi.mock('../../services/audioResampler', () => ({ resampleTo44100, applyFades, TARGET_SAMPLE_RATE: 44100 }));

import { KOKORO_MODEL_ARTIFACT, KOKORO_VOICE_ARTIFACTS } from '../../models/KokoroArtifactManifest';
import { renderRequestCancellation } from '../../repositories/renderRequestCancellation';
import { inferenceProgressStore } from '../../stores/inferenceProgressStore';
import { modelRegistryStore } from '../../stores/modelRegistryStore';
import { enqueueRender, renderQueueStore } from '../../stores/renderQueueStore';
import { cancelRender } from '../cancelRender';
import { renderKokoroTts } from '../renderKokoroTts';
import { supersedeBrowserRender } from '../supersedeBrowserRender';

const logger = { info: vi.fn() };

// The tokenizer's exact truncation warning (kokoroTokenizer.ts), pinned verbatim because
// the render refusal is keyed on that warning reaching the caller.
const TRUNCATION_WARNING = 'Kokoro input truncated: 700 tokens exceeded the 510-token limit, 190 dropped from the end';

function voice_embedding_buffer(): ArrayBuffer {
    return new ArrayBuffer(522_240);
}

function voice_hash(id: (typeof KOKORO_VOICE_ARTIFACTS)[number]['id']): string {
    return KOKORO_VOICE_ARTIFACTS.find((voice) => voice.id === id)!.sha256;
}

function stub_fetch_ok(buffer: ArrayBuffer): void {
    vi.stubGlobal(
        'fetch',
        vi.fn(() =>
            Promise.resolve({
                ok: true,
                statusText: 'OK',
                arrayBuffer: (): Promise<ArrayBuffer> => Promise.resolve(buffer),
            } as unknown as Response)
        )
    );
}

function callRender(
    overrides: Partial<Parameters<typeof renderKokoroTts>[0]> = {}
): ReturnType<typeof renderKokoroTts> {
    return renderKokoroTts({
        phraseId: 'phrase-1',
        text: 'hello there',
        speakerId: 'af_heart',
        ...overrides,
    });
}

describe('renderKokoroTts', () => {
    let modelDataPort: MessagePort;

    beforeEach(() => {
        loadOnnxSession.mockReset().mockResolvedValue(undefined);
        runKokoroTts.mockReset().mockResolvedValue({
            type: 'tts-result',
            requestId: 'req-1',
            audio: new Float32Array(2400),
            samplingRate: 24000,
        });
        modelDataPort = new MessageChannel().port1;
        readVerifiedModel.mockReset().mockResolvedValue(modelDataPort);
        readRenderCache.mockReset().mockResolvedValue(null);
        writeRenderCache.mockReset().mockResolvedValue(undefined);
        getStorageStatus.mockReset().mockResolvedValue({ usedBytes: 321 });
        modelRegistryStore.update((state) => (state ? { ...state, storageUsedBytes: 12 } : state));
        computeRenderCacheKey.mockReset().mockResolvedValue('cache-key-1');
        textToKokoroInputIds.mockReset().mockReturnValue({ inputIds: [1n, 2n, 3n], tokenCount: 3, warnings: [] });
        resampleTo44100.mockReset().mockImplementation(({ audio }: { audio: Float32Array }) => Promise.resolve(audio));
        applyFades.mockReset();
        sha256ArrayBuffer.mockReset().mockResolvedValue(voice_hash('af_heart'));
        cancelOnnxRequest.mockReset();
        cancelTfjsRequest.mockReset();
        logger.info.mockReset();
        releaseGate.kokoro = true;
        renderQueueStore.set({ entries: [], cachedPhraseIds: [], phraseStatusMap: {}, phraseRequestIds: {} });
        inferenceProgressStore.set({ activeRenders: {} });
        injectDependencies(renderKokoroTts, {
            logger,
            readRenderCache,
            readVerifiedModel,
            supersedeBrowserRender,
            writeRenderCache,
            getStorageStatus,
        });
        stub_fetch_ok(voice_embedding_buffer());
    });

    it('refreshes the model manager from measured storage after writing the render', async () => {
        getStorageStatus.mockImplementation(async () => {
            expect(writeRenderCache).toHaveBeenCalledOnce();
            return { usedBytes: 321 };
        });
        await callRender();
        expect(getStorageStatus).toHaveBeenCalledOnce();
        expect(modelRegistryStore.value?.storageUsedBytes).toBe(321);
        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('preview');
    });

    it('does not publish storage or completion after cancellation during measurement', async () => {
        let finishMeasurement = (_value: { usedBytes: number }): void => undefined;
        getStorageStatus.mockImplementation(
            () =>
                new Promise((resolve) => {
                    finishMeasurement = resolve;
                })
        );
        const pending = callRender().catch((error: unknown) => error);
        await vi.waitFor(() => expect(getStorageStatus).toHaveBeenCalledOnce());
        const requestId = renderQueueStore.value?.entries[0]?.requestId;
        expect(requestId).toBeDefined();
        cancelRender({ phraseId: 'phrase-1', requestId: requestId! });
        finishMeasurement({ usedBytes: 321 });
        expect(await pending).toBeInstanceOf(Error);
        expect(modelRegistryStore.value?.storageUsedBytes).toBe(12);
        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).not.toBe('preview');
    });

    it('rejects rendering while Kokoro artifacts are withheld', async () => {
        releaseGate.kokoro = false;

        await expect(callRender()).rejects.toThrow(/not admitted in this release/);
        expect(readVerifiedModel).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('should return the cached render without touching the inference worker', async () => {
        const cached = new Float32Array([0.1, 0.2, 0.3]);
        readRenderCache.mockResolvedValue(cached);

        const result = await callRender();

        expect(result.audio).toBe(cached);
        expect(result.sampleRate).toBe(44100);
        expect(result.provenance).toMatchObject({
            modelId: KOKORO_MODEL_ARTIFACT.id,
            voiceId: 'af_heart',
            renderQuality: 'standard',
            tier: 'browser-preview',
        });
        expect(loadOnnxSession).not.toHaveBeenCalled();
        expect(runKokoroTts).not.toHaveBeenCalled();
        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('preview');
    });

    // Regression (#3761): the render used to destructure only inputIds/tokenCount, discarding
    // the tokenizer's truncation warning — it rendered and cached just the text's prefix and
    // the inspector announced success. The refusal is keyed on that warning: dropping it again
    // lets this render reach inference and reds the test.
    it('refuses to render text the tokenizer truncated, before queueing or inference', async () => {
        textToKokoroInputIds.mockReturnValue({
            inputIds: new BigInt64Array(512),
            tokenCount: 510,
            warnings: [TRUNCATION_WARNING],
        });

        await expect(callRender()).rejects.toThrow(TRUNCATION_WARNING);
        await expect(callRender()).rejects.toThrow(/Shorten the text and render again/);

        expect(renderQueueStore.value?.entries).toEqual([]);
        expect(readRenderCache).not.toHaveBeenCalled();
        expect(readVerifiedModel).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(runKokoroTts).not.toHaveBeenCalled();
        expect(writeRenderCache).not.toHaveBeenCalled();
    });

    // The refusal is a function of the text alone, so a render cached by a version that still
    // truncated must never be served either.
    it('refuses truncated text even when audio for the same input is already cached', async () => {
        textToKokoroInputIds.mockReturnValue({
            inputIds: new BigInt64Array(512),
            tokenCount: 510,
            warnings: [TRUNCATION_WARNING],
        });
        readRenderCache.mockResolvedValue(new Float32Array([0.1, 0.2, 0.3]));

        await expect(callRender()).rejects.toThrow(/510-token limit/);
        expect(readRenderCache).not.toHaveBeenCalled();
    });

    it('still renders when the tokenizer only warns about dropped unknown phonemes', async () => {
        textToKokoroInputIds.mockReturnValue({
            inputIds: [1n, 2n, 3n],
            tokenCount: 3,
            warnings: ['Kokoro tokenizer dropped 1 phoneme(s) absent from the vocabulary: ZZQ'],
        });

        await expect(callRender()).resolves.toMatchObject({ sampleRate: 44100 });
        expect(runKokoroTts).toHaveBeenCalledOnce();
    });

    // End-to-end guard against the warning text drifting away from the refusal's matcher:
    // real tokenizer, real phonemizer, no inference.
    it('refuses real over-limit text through the actual tokenizer', async () => {
        const actual = await vi.importActual<typeof import('../../services/kokoroTokenizer')>(
            '../../services/kokoroTokenizer'
        );
        textToKokoroInputIds.mockImplementation(actual.textToKokoroInputIds);
        // Repeated short words overflow the 510-phoneme-token budget and push the sentinel
        // word past it — the exact silent ending-word loss the refusal must prevent.
        const longText = `${Array.from({ length: 400 }, () => 'wonderful').join(' ')} sentinel`;

        await expect(callRender({ text: longText })).rejects.toThrow(/510-token limit/);
        expect(runKokoroTts).not.toHaveBeenCalled();
        expect(writeRenderCache).not.toHaveBeenCalled();
    });

    it('does not resume preparation after its queued request is cancelled', async () => {
        const pendingCache = deferred<Float32Array | null>();
        readRenderCache.mockReturnValue(pendingCache.promise);

        const render = callRender();
        await vi.waitFor(() => expect(readRenderCache).toHaveBeenCalledOnce());
        const requestId = renderQueueStore.value?.entries[0]?.requestId;
        expect(requestId).toBeDefined();
        expect(inferenceProgressStore.value?.activeRenders).toEqual({});

        cancelRender({ phraseId: 'phrase-1', requestId: requestId! });
        expect(cancelOnnxRequest).not.toHaveBeenCalled();
        expect(cancelTfjsRequest).not.toHaveBeenCalled();
        pendingCache.resolve(null);

        await expect(render).rejects.toThrow(/cancelled or superseded/);
        expect(readVerifiedModel).not.toHaveBeenCalled();
        expect(loadOnnxSession).not.toHaveBeenCalled();
        expect(runKokoroTts).not.toHaveBeenCalled();
        expect(writeRenderCache).not.toHaveBeenCalled();
        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('not-rendered');
    });

    it('does not cancel a worker during voice preparation', async () => {
        const pendingVoice = deferred<Response>();
        sha256ArrayBuffer.mockResolvedValue(voice_hash('bm_george'));
        vi.stubGlobal(
            'fetch',
            vi.fn(() => pendingVoice.promise)
        );

        const render = callRender({ speakerId: 'bm_george' });
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        const requestId = renderQueueStore.value?.entries[0]?.requestId;
        expect(requestId).toBeDefined();
        expect(inferenceProgressStore.value?.activeRenders).toEqual({});

        cancelRender({ phraseId: 'phrase-1', requestId: requestId! });
        expect(cancelOnnxRequest).not.toHaveBeenCalled();
        expect(cancelTfjsRequest).not.toHaveBeenCalled();
        pendingVoice.resolve({
            ok: true,
            statusText: 'OK',
            arrayBuffer: (): Promise<ArrayBuffer> => Promise.resolve(voice_embedding_buffer()),
        } as Response);

        await expect(render).rejects.toThrow(/cancelled or superseded/);
        expect(runKokoroTts).not.toHaveBeenCalled();
    });

    it('closes a model port returned after cancellation before it reaches the worker', async () => {
        const pendingModel = deferred<MessagePort | null>();
        const latePort = { close: vi.fn() } as unknown as MessagePort;
        readVerifiedModel.mockReturnValue(pendingModel.promise);

        const render = callRender();
        await vi.waitFor(() => expect(readVerifiedModel).toHaveBeenCalledOnce());
        const requestId = renderQueueStore.value?.entries[0]?.requestId;
        expect(requestId).toBeDefined();

        cancelRender({ phraseId: 'phrase-1', requestId: requestId! });
        pendingModel.resolve(latePort);

        await expect(render).rejects.toThrow(/cancelled or superseded/);
        expect(latePort.close).toHaveBeenCalledOnce();
        expect(loadOnnxSession).not.toHaveBeenCalled();
        expect(runKokoroTts).not.toHaveBeenCalled();
    });

    it('does not continue after cancellation while the ONNX session is loading', async () => {
        const pendingSession = deferred<void>();
        loadOnnxSession.mockReturnValue(pendingSession.promise);

        const render = callRender();
        await vi.waitFor(() => expect(loadOnnxSession).toHaveBeenCalledOnce());
        const requestId = renderQueueStore.value?.entries[0]?.requestId;
        expect(requestId).toBeDefined();

        cancelRender({ phraseId: 'phrase-1', requestId: requestId! });
        pendingSession.resolve();

        await expect(render).rejects.toThrow(/cancelled or superseded/);
        expect(fetch).not.toHaveBeenCalled();
        expect(runKokoroTts).not.toHaveBeenCalled();
        expect(writeRenderCache).not.toHaveBeenCalled();
        expect(renderQueueStore.value?.cachedPhraseIds).toEqual([]);
        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('not-rendered');
    });

    it('does not continue after cancellation while the first resample is in flight', async () => {
        const pendingResample = deferred<Float32Array>();
        resampleTo44100.mockReturnValue(pendingResample.promise);

        const render = callRender();
        await vi.waitFor(() => expect(resampleTo44100).toHaveBeenCalledOnce());
        const requestId = renderQueueStore.value?.entries[0]?.requestId;
        expect(requestId).toBeDefined();

        cancelRender({ phraseId: 'phrase-1', requestId: requestId! });
        pendingResample.resolve(new Float32Array(44100));

        await expect(render).rejects.toThrow(/cancelled or superseded/);
        expect(writeRenderCache).not.toHaveBeenCalled();
        expect(renderQueueStore.value?.cachedPhraseIds).toEqual([]);
        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('not-rendered');
    });

    it('does not continue after cancellation while the stretch resample is in flight', async () => {
        const pendingStretch = deferred<Float32Array>();
        resampleTo44100.mockResolvedValueOnce(new Float32Array(44100)).mockReturnValueOnce(pendingStretch.promise);

        const render = callRender({ targetDurationSec: 2 });
        await vi.waitFor(() => expect(resampleTo44100).toHaveBeenCalledTimes(2));
        const requestId = renderQueueStore.value?.entries[0]?.requestId;
        expect(requestId).toBeDefined();

        cancelRender({ phraseId: 'phrase-1', requestId: requestId! });
        pendingStretch.resolve(new Float32Array(88200));

        await expect(render).rejects.toThrow(/cancelled or superseded/);
        expect(writeRenderCache).not.toHaveBeenCalled();
        expect(renderQueueStore.value?.cachedPhraseIds).toEqual([]);
        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('not-rendered');
    });

    it('does not publish audio after cancellation while inference is in flight', async () => {
        const pendingInference = deferred<{
            type: 'tts-result';
            requestId: string;
            audio: Float32Array;
            samplingRate: number;
        }>();
        runKokoroTts.mockReturnValue(pendingInference.promise);

        const render = callRender();
        await vi.waitFor(() => expect(runKokoroTts).toHaveBeenCalledOnce());
        const requestId = renderQueueStore.value?.entries[0]?.requestId;
        expect(requestId).toBeDefined();
        expect(inferenceProgressStore.value?.activeRenders[requestId!]).toMatchObject({
            phraseId: 'phrase-1',
            pipeline: 'kokoro',
        });

        cancelRender({ phraseId: 'phrase-1', requestId: requestId! });
        expect(cancelOnnxRequest).toHaveBeenCalledOnce();
        expect(cancelOnnxRequest).toHaveBeenCalledWith(requestId);
        expect(cancelTfjsRequest).not.toHaveBeenCalled();
        pendingInference.resolve({
            type: 'tts-result',
            requestId: requestId!,
            audio: new Float32Array(2400),
            samplingRate: 24000,
        });

        await expect(render).rejects.toThrow(/cancelled or superseded/);
        expect(writeRenderCache).not.toHaveBeenCalled();
        expect(renderQueueStore.value?.cachedPhraseIds).toEqual([]);
        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('not-rendered');
    });

    it('does not publish completion after cancellation while the cache write is in flight', async () => {
        const pendingWrite = deferred<void>();
        writeRenderCache.mockReturnValue(pendingWrite.promise);

        const render = callRender();
        await vi.waitFor(() => expect(writeRenderCache).toHaveBeenCalledOnce());
        const requestId = renderQueueStore.value?.entries[0]?.requestId;
        expect(requestId).toBeDefined();
        expect(inferenceProgressStore.value?.activeRenders).toEqual({});

        cancelRender({ phraseId: 'phrase-1', requestId: requestId! });
        expect(cancelOnnxRequest).not.toHaveBeenCalled();
        expect(cancelTfjsRequest).not.toHaveBeenCalled();
        pendingWrite.resolve();

        await expect(render).rejects.toThrow(/cancelled or superseded/);
        expect(renderQueueStore.value?.cachedPhraseIds).toEqual([]);
        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('not-rendered');
    });

    it('does not let an older delayed cache hit reclaim a phrase from a newer render', async () => {
        const oldCache = deferred<Float32Array | null>();
        const newerInference = deferred<{
            type: 'tts-result';
            requestId: string;
            audio: Float32Array;
            samplingRate: number;
        }>();
        const cached = new Float32Array([0.25, 0.5]);
        computeRenderCacheKey.mockResolvedValueOnce('old-cache-key').mockResolvedValueOnce('new-cache-key');
        readRenderCache.mockImplementation(({ cacheKey }) =>
            cacheKey === 'old-cache-key' ? oldCache.promise : Promise.resolve(null)
        );
        runKokoroTts.mockReturnValueOnce(newerInference.promise);

        const oldRender = callRender({ text: 'old request' });
        await vi.waitFor(() => expect(readRenderCache).toHaveBeenCalledWith({ cacheKey: 'old-cache-key' }));

        const newerRender = callRender({ text: 'new request' });
        await vi.waitFor(() => expect(runKokoroTts).toHaveBeenCalledOnce());
        const newerOwner = renderQueueStore.value?.entries[0];
        expect(newerOwner).toMatchObject({ phraseId: 'phrase-1', pipeline: 'kokoro', status: 'rendering-browser' });

        oldCache.resolve(cached);
        await expect(oldRender).rejects.toThrow(/cancelled or superseded/);

        expect(renderQueueStore.value?.entries).toEqual([newerOwner]);
        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('rendering-browser');
        expect(renderQueueStore.value?.cachedPhraseIds).not.toContain('old-cache-key');

        newerInference.resolve({
            type: 'tts-result',
            requestId: newerOwner!.requestId,
            audio: new Float32Array(2400),
            samplingRate: 24000,
        });
        await newerRender;

        expect(renderQueueStore.value?.entries).toEqual([]);
        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('preview');
        expect(renderQueueStore.value?.cachedPhraseIds).toContain('new-cache-key');
    });

    it('aborts a queued DDSP owner through TFJS when Kokoro replaces the phrase', async () => {
        const ddspLease = renderRequestCancellation.own('phrase-1', 'ddsp-old');
        enqueueRender({
            phraseId: 'phrase-1',
            requestId: 'ddsp-old',
            pipeline: 'ddsp',
            status: 'queued',
            queuedAt: 1,
        });

        await callRender();
        const ddspAborted = ddspLease.signal.aborted;
        ddspLease.dispose();

        expect(ddspAborted).toBe(true);
        expect(cancelTfjsRequest).toHaveBeenCalledWith('ddsp-old');
        expect(cancelOnnxRequest).not.toHaveBeenCalledWith('ddsp-old');
    });

    it('should throw a re-download message when the Kokoro model is absent or invalid', async () => {
        readVerifiedModel.mockResolvedValue(null);

        await expect(callRender()).rejects.toThrow(/absent or failed verification/);

        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('error');
        expect(Object.keys(inferenceProgressStore.value?.activeRenders ?? {})).toHaveLength(0);
    });

    it('should throw when Kokoro inference produces no audio', async () => {
        runKokoroTts.mockResolvedValue({
            type: 'tts-result',
            requestId: 'req-1',
            audio: new Float32Array(0),
            samplingRate: 24000,
        });

        await expect(callRender()).rejects.toThrow(/produced no audio/);

        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('error');
    });

    it('should run the full render pipeline and cache the result on a cache miss', async () => {
        sha256ArrayBuffer.mockResolvedValue(voice_hash('af_nicole'));
        const result = await callRender({ speakerId: 'af_nicole', speed: 1.5 });

        expect(loadOnnxSession).toHaveBeenCalledOnce();
        expect(loadOnnxSession.mock.calls[0]?.[0]?.modelId).toBe(KOKORO_MODEL_ARTIFACT.id);
        expect(loadOnnxSession.mock.calls[0]?.[0]?.modelDataPort).toBe(modelDataPort);
        expect(fetch).toHaveBeenCalledWith(
            expect.stringContaining('/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231/voices/af_nicole.bin'),
            { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' }
        );
        expect(runKokoroTts).toHaveBeenCalledWith(expect.objectContaining({ inputIds: [1n, 2n, 3n], speed: 1.5 }));
        expect(applyFades).toHaveBeenCalledWith(expect.any(Float32Array), 441);
        expect(writeRenderCache).toHaveBeenCalledWith({ cacheKey: 'cache-key-1', audio: expect.any(Float32Array) });
        expect(result.sampleRate).toBe(44100);
        expect(result.provenance.voiceId).toBe('af_nicole');
        expect(renderQueueStore.value?.phraseStatusMap['phrase-1']).toBe('preview');
        expect(renderQueueStore.value?.cachedPhraseIds).toContain('cache-key-1');
        expect(Object.keys(inferenceProgressStore.value?.activeRenders ?? {})).toHaveLength(0);
    });

    it('should time-stretch the output when the target duration differs from the rendered duration', async () => {
        // Force the post-resample length to a clean 1 second at 44.1kHz so the
        // stretch ratio below is exact and not dependent on the identity mock's
        // pass-through of the pre-resample sample count.
        resampleTo44100.mockResolvedValueOnce(new Float32Array(44100));

        sha256ArrayBuffer.mockResolvedValue(voice_hash('af_sky'));
        await callRender({ speakerId: 'af_sky', targetDurationSec: 2 });

        // One resample 24k→44.1k, plus one stretch resample — ratio 0.5 is far outside the 0.01 tolerance.
        expect(resampleTo44100).toHaveBeenCalledTimes(2);
        const secondCall = resampleTo44100.mock.calls[1]?.[0];
        expect(secondCall?.fromSampleRate).toBe(Math.round(44100 * 0.5));
    });

    it('should skip time-stretching when the requested duration already matches', async () => {
        runKokoroTts.mockResolvedValue({
            type: 'tts-result',
            requestId: 'req-1',
            audio: new Float32Array(44100),
            samplingRate: 24000,
        });

        sha256ArrayBuffer.mockResolvedValue(voice_hash('am_adam'));
        await callRender({ speakerId: 'am_adam', targetDurationSec: 1 });

        expect(resampleTo44100).toHaveBeenCalledTimes(1);
    });

    it('should throw when the voice embedding CDN fetch fails', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(() => Promise.resolve({ ok: false, statusText: 'Not Found' } as unknown as Response))
        );

        await expect(callRender({ speakerId: 'am_michael' })).rejects.toThrow(
            /Failed to fetch Kokoro voice embedding for "am_michael": Not Found/
        );
        sha256ArrayBuffer.mockResolvedValue(voice_hash('am_michael'));
        stub_fetch_ok(voice_embedding_buffer());
        await callRender({ speakerId: 'am_michael' });
        expect(fetch).toHaveBeenCalledOnce();
        expect(runKokoroTts).toHaveBeenCalledOnce();
    });

    it('should reject an unknown voice before reading or fetching artifacts', async () => {
        await expect(callRender({ speakerId: 'not-a-voice' })).rejects.toThrow(/Unknown Kokoro voice/);

        expect(readVerifiedModel).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it('should reject a voice embedding with the wrong byte length', async () => {
        stub_fetch_ok(new ArrayBuffer(40));

        await expect(callRender({ speakerId: 'bf_emma' })).rejects.toThrow(/has 40 bytes; expected 522240/);
        expect(sha256ArrayBuffer).not.toHaveBeenCalled();
    });

    it('should reject a voice embedding with the wrong digest', async () => {
        sha256ArrayBuffer.mockResolvedValue('0'.repeat(64));

        await expect(callRender({ speakerId: 'bf_isabella' })).rejects.toThrow(/failed SHA-256 verification/);
    });

    it('selects independent style slices and clamps the token index from a verified cached voice', async () => {
        const buffer = voice_embedding_buffer();
        const values = new Float32Array(buffer);
        values.fill(0.25, 256, 512);
        values.fill(0.75, values.length - 256);
        sha256ArrayBuffer.mockResolvedValue(voice_hash('af_bella'));
        stub_fetch_ok(buffer);
        textToKokoroInputIds.mockReturnValueOnce({ inputIds: [1n], tokenCount: 1, warnings: [] });
        await callRender({ speakerId: 'af_bella' });
        const first = runKokoroTts.mock.calls[0]![0].style;
        expect(first).toHaveLength(256);
        expect(first[0]).toBe(0.25);
        first.fill(99);

        textToKokoroInputIds.mockReturnValueOnce({ inputIds: [1n], tokenCount: 9999, warnings: [] });
        await callRender({ speakerId: 'af_bella' });
        const second = runKokoroTts.mock.calls[1]![0].style;
        expect(second).toHaveLength(256);
        expect(second[0]).toBe(0.75);
        expect(second.buffer).not.toBe(first.buffer);
        textToKokoroInputIds.mockReturnValueOnce({ inputIds: [1n], tokenCount: 1, warnings: [] });
        await callRender({ speakerId: 'af_bella' });
        expect(runKokoroTts.mock.calls[2]![0].style[0]).toBe(0.25);
        expect(fetch).toHaveBeenCalledOnce();
    });

    it('should include targetDurationSec in the cache key calculation', async () => {
        const textDecoder = new TextDecoder();
        await callRender({ speakerId: 'af_heart', targetDurationSec: 3.5 });

        expect(computeRenderCacheKey).toHaveBeenCalledTimes(1);
        const firstCall = computeRenderCacheKey.mock.calls[0]?.[0];
        expect(firstCall).toBeDefined();
        const decodedInput = textDecoder.decode(firstCall!.inputData);
        expect(decodedInput).toContain('3.5');
    });
});
