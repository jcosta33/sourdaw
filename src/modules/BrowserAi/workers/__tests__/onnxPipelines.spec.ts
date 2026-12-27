import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type TensorData, type WorkerRequest, type WorkerResponse } from '../../models/InferenceRequest';
import { KOKORO_MODEL_ARTIFACT } from '../../models/KokoroArtifactManifest';
import { mapOrtOutputsToTensorData, runDiffSingerPhrase, runKokoroOnnx, tensorDataToOrt } from '../onnx/pipelines';

import type { OrtInferenceSession, OrtModule, OrtTensor } from '../onnx/sessions';

const sessionMocks = vi.hoisted(() => ({
    getOrt: vi.fn(),
    getCachedSession: vi.fn(),
}));

vi.mock('../onnx/sessions', () => ({
    getOrt: sessionMocks.getOrt,
    getCachedSession: sessionMocks.getCachedSession,
}));

const VOICEBANK_ID = 'voicebank-a';
const DIFFSINGER_REQUEST_ID = 'phrase-1';
const KOKORO_REQUEST_ID = 'tts-1';

type RunDiffSingerRequest = Extract<WorkerRequest, { type: 'run-diffsinger-phrase' }>;
type StageName = 'linguistic' | 'dur' | 'pitch' | 'variance' | 'acoustic' | 'vocoder';
type StageOutputs = Record<string, FakeTensor>;
type DiffSingerOutputs = Record<StageName, StageOutputs>;
type FilledStage = 'none' | StageName;
type SessionRun = (feeds: Record<string, OrtTensor>) => Promise<Record<string, OrtTensor>>;

class FakeTensor implements OrtTensor {
    static instances: FakeTensor[] = [];
    readonly type: string;
    readonly data: OrtTensor['data'];
    readonly dims: number[];
    readonly dispose = vi.fn();

    constructor(type: string, data: ArrayBuffer | OrtTensor['data'], dims: number[]) {
        this.type = type;
        this.data = data instanceof ArrayBuffer ? new Float32Array(data) : data;
        this.dims = dims;
        FakeTensor.instances.push(this);
    }
}

function createOrtModule(): OrtModule {
    return {
        InferenceSession: { create: vi.fn<OrtModule['InferenceSession']['create']>() },
        Tensor: FakeTensor,
        env: { wasm: { numThreads: 1 }, logLevel: 'error' },
    };
}

function diffSingerRequest(speakerEmbed?: Float32Array): RunDiffSingerRequest {
    const request: RunDiffSingerRequest = {
        type: 'run-diffsinger-phrase',
        requestId: DIFFSINGER_REQUEST_ID,
        voicebankId: VOICEBANK_ID,
        tokenIds: [11, 22, 33],
        wordDiv: [0, 1],
        wordDur: [2, 3],
        noteMidi: Float32Array.from([60, 62]),
        noteDur: BigInt64Array.from([1n, 2n]),
        durationFrames: 4,
        steps: 5,
        depth: 0.6,
    };
    if (speakerEmbed) {
        request.speakerEmbed = speakerEmbed;
    }
    return request;
}

function emptyOutputs(): DiffSingerOutputs {
    return { linguistic: {}, dur: {}, pitch: {}, variance: {}, acoustic: {}, vocoder: {} };
}

function linguisticOutputs(): StageOutputs {
    return {
        encoder_out: new FakeTensor('float32', new Float32Array([0.25, -0.25]), [1, 3, 8]),
        x_masks: new FakeTensor('float32', new Float32Array([1, 1, 1]), [1, 3]),
    };
}

function durationOutputs(): StageOutputs {
    return { ph_dur: new FakeTensor('float32', new Float32Array([1, 2, 3]), [1, 3]) };
}

function pitchOutputs(): StageOutputs {
    return { pitch_pred: new FakeTensor('float32', new Float32Array([110, 120, 130, 140]), [1, 4]) };
}

function expressionOutputs(): StageOutputs {
    return {
        energy_pred: new FakeTensor('float32', new Float32Array([0.4, 0.5]), [1, 2]),
        breathiness_pred: new FakeTensor('float32', new Float32Array([0.1, 0.2]), [1, 2]),
    };
}

function acousticOutputs(): StageOutputs {
    return { mel: new FakeTensor('float32', new Float32Array([0.1, 0.2, 0.3, 0.4]), [1, 4]) };
}

function vocoderOutputs(): StageOutputs {
    return { waveform: new FakeTensor('float32', new Float32Array([0.1, -0.2, 0.3]), [3]) };
}

function createOutputsThrough(stage: FilledStage): DiffSingerOutputs {
    const outputs = emptyOutputs();
    if (stage === 'none') {
        return outputs;
    }
    outputs.linguistic = linguisticOutputs();
    if (stage === 'linguistic') {
        return outputs;
    }
    outputs.dur = durationOutputs();
    if (stage === 'dur') {
        return outputs;
    }
    outputs.pitch = pitchOutputs();
    if (stage === 'pitch') {
        return outputs;
    }
    outputs.acoustic = acousticOutputs();
    if (stage === 'acoustic') {
        return outputs;
    }
    outputs.vocoder = vocoderOutputs();
    return outputs;
}

function createSuccessOutputs(withExpression: boolean, acousticKey: 'mel' | 'spectrogram' = 'mel'): DiffSingerOutputs {
    const outputs = createOutputsThrough('pitch');
    if (withExpression) {
        outputs.variance = expressionOutputs();
    }
    outputs.acoustic = { [acousticKey]: new FakeTensor('float32', new Float32Array([0.1, 0.2, 0.3, 0.4]), [1, 4]) };
    outputs.vocoder = vocoderOutputs();
    return outputs;
}

function fixtureTensor(outputs: DiffSingerOutputs, stage: StageName, name: string): FakeTensor {
    const tensor = outputs[stage][name];
    if (!tensor) {
        throw new Error(`Missing fixture tensor ${stage}.${name}`);
    }
    return tensor;
}

function installDiffSingerSessions(outputs: DiffSingerOutputs) {
    const runs = {
        linguistic: vi.fn<SessionRun>().mockResolvedValue(outputs.linguistic),
        dur: vi.fn<SessionRun>().mockResolvedValue(outputs.dur),
        pitch: vi.fn<SessionRun>().mockResolvedValue(outputs.pitch),
        variance: vi.fn<SessionRun>().mockResolvedValue(outputs.variance),
        acoustic: vi.fn<SessionRun>().mockResolvedValue(outputs.acoustic),
        vocoder: vi.fn<SessionRun>().mockResolvedValue(outputs.vocoder),
    };
    const sessions = new Map<string, { session: OrtInferenceSession }>([
        [`${VOICEBANK_ID}/linguistic`, { session: { run: runs.linguistic, release: vi.fn() } }],
        [`${VOICEBANK_ID}/dur`, { session: { run: runs.dur, release: vi.fn() } }],
        [`${VOICEBANK_ID}/pitch`, { session: { run: runs.pitch, release: vi.fn() } }],
        [`${VOICEBANK_ID}/variance`, { session: { run: runs.variance, release: vi.fn() } }],
        [`${VOICEBANK_ID}/acoustic`, { session: { run: runs.acoustic, release: vi.fn() } }],
        ['shared/vocoder', { session: { run: runs.vocoder, release: vi.fn() } }],
    ]);
    sessionMocks.getCachedSession.mockImplementation((modelId: string) => sessions.get(modelId));
    return runs;
}

function installKokoroSession(outputs: Record<string, FakeTensor>) {
    const run = vi.fn<SessionRun>().mockResolvedValue(outputs);
    sessionMocks.getCachedSession.mockImplementation((modelId: string) =>
        modelId === KOKORO_MODEL_ARTIFACT.id ? { session: { run, release: vi.fn() } } : undefined
    );
    return run;
}

function feedsOf(run: { mock: { calls: unknown[][] } }): Record<string, FakeTensor> {
    return run.mock.calls[0]?.[0] as Record<string, FakeTensor>;
}

function expectTensorsDisposed(): void {
    expect(FakeTensor.instances.length).toBeGreaterThan(0);
    for (const tensor of FakeTensor.instances) {
        expect(tensor.dispose).toHaveBeenCalledOnce();
    }
}

function expectProgress(requestId: string, entries: ReadonlyArray<readonly [string, number]>): void {
    expect(self.postMessage).toHaveBeenCalledTimes(entries.length);
    for (const [index, [stage, progress]] of entries.entries()) {
        expect(self.postMessage).toHaveBeenNthCalledWith(index + 1, {
            type: 'inference-progress',
            requestId,
            stage,
            progress,
        } satisfies WorkerResponse);
    }
}

function expectTiledSpeakerEmbed(tensor: FakeTensor | undefined, frames: number, embed: Float32Array): void {
    expect(tensor).toMatchObject({ type: 'float32', dims: [1, frames, 256] });
    const data = tensor?.data;
    if (!(data instanceof Float32Array)) {
        throw new TypeError('Speaker embedding tensor is not float32');
    }
    expect(data.length).toBe(frames * 256);
    for (let frame = 0; frame < frames; frame += 1) {
        expect(data.subarray(frame * 256, (frame + 1) * 256)).toEqual(embed);
    }
}

const DIFFSINGER_PROGRESS: ReadonlyArray<readonly [string, number]> = [
    ['Encoding phonemes', 0.05],
    ['Encoding phonemes', 0.15],
    ['Predicting durations', 0.2],
    ['Predicting durations', 0.3],
    ['Predicting pitch', 0.35],
    ['Predicting pitch', 0.5],
    ['Predicting expression', 0.55],
    ['Predicting expression', 0.65],
    ['Rendering mel-spectrogram', 0.68],
    ['Rendering mel-spectrogram', 0.82],
    ['Running vocoder', 0.87],
    ['Running vocoder', 0.98],
];

let ort: OrtModule;

beforeEach(() => {
    sessionMocks.getOrt.mockReset();
    sessionMocks.getCachedSession.mockReset();
    FakeTensor.instances = [];
    ort = createOrtModule();
    sessionMocks.getOrt.mockResolvedValue(ort);
    self.postMessage = vi.fn();
});

describe('onnx pipeline tensor helpers', () => {
    it('maps each worker tensor type to the matching ONNX runtime tensor type', () => {
        const cases: ReadonlyArray<readonly [TensorData['type'], TensorData['data']]> = [
            ['int64', new BigInt64Array([3n])],
            ['int32', new Int32Array([4])],
            ['bool', new Uint8Array([1])],
            ['float32', new Float32Array([0.5])],
        ];
        for (const [type, data] of cases) {
            const mapped = tensorDataToOrt(ort, { type, data, dims: [1] });
            expect(mapped).toBeInstanceOf(FakeTensor);
            expect(mapped).toMatchObject({ type, dims: [1] });
            expect(mapped.data).toBe(data);
        }
        expect(FakeTensor.instances).toHaveLength(4);
    });

    it('classifies runtime outputs by their typed-array data type', () => {
        const outputs = {
            int64: new FakeTensor('int64', new BigInt64Array([7n]), [1]),
            int32: new FakeTensor('int32', new Int32Array([1, 2]), [2]),
            bool: new FakeTensor('bool', new Uint8Array([0, 1]), [1, 2]),
            float32: new FakeTensor('float32', new Float32Array([0.25]), [1]),
        };

        const mapped = mapOrtOutputsToTensorData(outputs);

        expect(Object.keys(mapped)).toEqual(['int64', 'int32', 'bool', 'float32']);
        expect(mapped.int64).toMatchObject({ type: 'int64', dims: [1] });
        expect(mapped.int32).toMatchObject({ type: 'int32', dims: [2] });
        expect(mapped.bool).toMatchObject({ type: 'bool', dims: [1, 2] });
        expect(mapped.float32).toMatchObject({ type: 'float32', dims: [1] });
        expect(mapped.int64?.data).toBe(outputs.int64.data);
        expect(mapped.int32?.data).toBe(outputs.int32.data);
        expect(mapped.bool?.data).toBe(outputs.bool.data);
        expect(mapped.float32?.data).toBe(outputs.float32.data);
    });
});

describe('runDiffSingerPhrase', () => {
    it('runs all six stages with the expected feeds, progress messages, and a disposable waveform copy', async () => {
        const outputs = createSuccessOutputs(false);
        const runs = installDiffSingerSessions(outputs);
        const params = diffSingerRequest();

        const audio = await runDiffSingerPhrase(DIFFSINGER_REQUEST_ID, params);

        expectProgress(DIFFSINGER_REQUEST_ID, DIFFSINGER_PROGRESS);
        expect(audio).toBeInstanceOf(Float32Array);
        expect(audio).toEqual(new Float32Array([0.1, -0.2, 0.3]));
        expect(audio).not.toBe(outputs.vocoder.waveform?.data);
        audio[0] = 99;
        expect(outputs.vocoder.waveform?.data).toEqual(new Float32Array([0.1, -0.2, 0.3]));

        const linguisticFeeds = feedsOf(runs.linguistic);
        expect(Object.keys(linguisticFeeds)).toEqual(['tokens', 'word_div', 'word_dur']);
        expect(linguisticFeeds.tokens).toMatchObject({ type: 'int64', dims: [1, 3] });
        expect(linguisticFeeds.tokens?.data).toEqual(BigInt64Array.from([11n, 22n, 33n]));
        expect(linguisticFeeds.word_div).toMatchObject({ type: 'int64', dims: [1, 2] });
        expect(linguisticFeeds.word_div?.data).toEqual(BigInt64Array.from([0n, 1n]));
        expect(linguisticFeeds.word_dur).toMatchObject({ type: 'int64', dims: [1, 2] });
        expect(linguisticFeeds.word_dur?.data).toEqual(BigInt64Array.from([2n, 3n]));

        const durFeeds = feedsOf(runs.dur);
        expect(Object.keys(durFeeds)).toEqual(['encoder_out', 'x_masks', 'note_midi', 'note_dur']);
        expect(durFeeds.encoder_out).toBe(fixtureTensor(outputs, 'linguistic', 'encoder_out'));
        expect(durFeeds.x_masks).toBe(fixtureTensor(outputs, 'linguistic', 'x_masks'));
        expect(durFeeds.note_midi).toMatchObject({ type: 'float32', dims: [1, 2] });
        expect(durFeeds.note_midi?.data).toBe(params.noteMidi);
        expect(durFeeds.note_dur).toMatchObject({ type: 'int64', dims: [1, 2] });
        expect(durFeeds.note_dur?.data).toBe(params.noteDur);

        const phDur = fixtureTensor(outputs, 'dur', 'ph_dur');
        const pitchFeeds = feedsOf(runs.pitch);
        expect(Object.keys(pitchFeeds)).toEqual([
            'encoder_out',
            'ph_dur',
            'note_midi',
            'note_dur',
            'pitch',
            'retake',
            'steps',
        ]);
        expect(pitchFeeds.encoder_out).toBe(durFeeds.encoder_out);
        expect(pitchFeeds.ph_dur).toBe(phDur);
        expect(pitchFeeds.note_midi).toBe(durFeeds.note_midi);
        expect(pitchFeeds.note_dur).toBe(durFeeds.note_dur);
        expect(pitchFeeds.pitch).toMatchObject({ type: 'float32', dims: [1, 4] });
        expect(pitchFeeds.pitch?.data).toEqual(new Float32Array(4));
        expect(pitchFeeds.retake).toMatchObject({ type: 'bool', dims: [1, 3] });
        expect(pitchFeeds.retake?.data).toEqual(new Uint8Array([1, 1, 1]));
        expect(pitchFeeds.steps).toMatchObject({ type: 'int64', dims: [1] });
        expect(pitchFeeds.steps?.data).toEqual(new BigInt64Array([5n]));

        const pitchPred = fixtureTensor(outputs, 'pitch', 'pitch_pred');
        const varianceFeeds = feedsOf(runs.variance);
        expect(Object.keys(varianceFeeds)).toEqual(['encoder_out', 'x_masks', 'ph_dur', 'pitch', 'retake', 'steps']);
        expect(varianceFeeds.encoder_out).toBe(durFeeds.encoder_out);
        expect(varianceFeeds.x_masks).toBe(durFeeds.x_masks);
        expect(varianceFeeds.ph_dur).toBe(phDur);
        expect(varianceFeeds.pitch).toBe(pitchPred);
        expect(varianceFeeds.retake).toMatchObject({ type: 'bool', dims: [1, 3] });
        expect(varianceFeeds.steps).toBe(pitchFeeds.steps);

        const acousticFeeds = feedsOf(runs.acoustic);
        expect(Object.keys(acousticFeeds)).toEqual(['tokens', 'durations', 'f0', 'depth', 'steps']);
        expect(acousticFeeds.tokens).toBe(linguisticFeeds.tokens);
        expect(acousticFeeds.durations).toBe(phDur);
        expect(acousticFeeds.f0).toBe(pitchPred);
        expect(acousticFeeds.depth).toMatchObject({ type: 'float32', dims: [1] });
        expect(acousticFeeds.depth?.data).toEqual(Float32Array.from([0.6]));
        expect(acousticFeeds.steps).toBe(pitchFeeds.steps);

        const vocoderFeeds = feedsOf(runs.vocoder);
        expect(Object.keys(vocoderFeeds)).toEqual(['mel', 'f0']);
        expect(vocoderFeeds.mel).toBe(fixtureTensor(outputs, 'acoustic', 'mel'));
        expect(vocoderFeeds.f0).toBe(pitchPred);
        expectTensorsDisposed();
    });

    it('tiles the speaker embedding and forwards energy and breathiness tensors when present', async () => {
        const outputs = createSuccessOutputs(true);
        const runs = installDiffSingerSessions(outputs);
        const speakerEmbed = Float32Array.from({ length: 256 }, (_, index) => index / 256);
        const params = diffSingerRequest(speakerEmbed);

        const audio = await runDiffSingerPhrase(DIFFSINGER_REQUEST_ID, params);

        expect(audio).toEqual(new Float32Array([0.1, -0.2, 0.3]));
        expectProgress(DIFFSINGER_REQUEST_ID, DIFFSINGER_PROGRESS);

        const durFeeds = feedsOf(runs.dur);
        const pitchFeeds = feedsOf(runs.pitch);
        const varianceFeeds = feedsOf(runs.variance);
        const acousticFeeds = feedsOf(runs.acoustic);

        expect(Object.keys(durFeeds)).toEqual(['encoder_out', 'x_masks', 'note_midi', 'note_dur', 'spk_embed']);
        expect(Object.keys(pitchFeeds)).toEqual([
            'encoder_out',
            'ph_dur',
            'note_midi',
            'note_dur',
            'pitch',
            'retake',
            'steps',
            'spk_embed',
        ]);
        expect(Object.keys(varianceFeeds)).toEqual([
            'encoder_out',
            'x_masks',
            'ph_dur',
            'pitch',
            'retake',
            'steps',
            'spk_embed',
        ]);
        expect(Object.keys(acousticFeeds)).toEqual([
            'tokens',
            'durations',
            'f0',
            'depth',
            'steps',
            'energy',
            'breathiness',
            'spk_embed',
        ]);
        expect(acousticFeeds.energy).toBe(fixtureTensor(outputs, 'variance', 'energy_pred'));
        expect(acousticFeeds.breathiness).toBe(fixtureTensor(outputs, 'variance', 'breathiness_pred'));
        expectTiledSpeakerEmbed(durFeeds.spk_embed, 3, speakerEmbed);
        expectTiledSpeakerEmbed(pitchFeeds.spk_embed, 4, speakerEmbed);
        expectTiledSpeakerEmbed(varianceFeeds.spk_embed, 4, speakerEmbed);
        expectTiledSpeakerEmbed(acousticFeeds.spk_embed, 4, speakerEmbed);
        expectTensorsDisposed();
    });

    it('uses the first acoustic output when the mel key is absent', async () => {
        const outputs = createSuccessOutputs(false, 'spectrogram');
        const runs = installDiffSingerSessions(outputs);

        const audio = await runDiffSingerPhrase(DIFFSINGER_REQUEST_ID, diffSingerRequest());

        const spectrogram = fixtureTensor(outputs, 'acoustic', 'spectrogram');
        expect(feedsOf(runs.vocoder).mel).toBe(spectrogram);
        expect(audio).toEqual(new Float32Array([0.1, -0.2, 0.3]));
        expectTensorsDisposed();
    });

    it('disposes tracked tensors when a stage rejects', async () => {
        const runs = installDiffSingerSessions(createOutputsThrough('dur'));
        runs.pitch.mockRejectedValue(new Error('pitch run failed'));

        await expect(runDiffSingerPhrase(DIFFSINGER_REQUEST_ID, diffSingerRequest())).rejects.toThrow(
            'pitch run failed'
        );

        expectTensorsDisposed();
    });

    const missingOutputCases: ReadonlyArray<{
        name: string;
        message: string;
        createOutputs: () => DiffSingerOutputs;
    }> = [
        {
            name: 'encoder_out',
            message: 'Linguistic encoder produced no encoder_out output',
            createOutputs: () => createOutputsThrough('none'),
        },
        {
            name: 'x_masks',
            message: 'Linguistic encoder produced no x_masks output',
            createOutputs: () => {
                const outputs = emptyOutputs();
                outputs.linguistic = {
                    encoder_out: new FakeTensor('float32', new Float32Array([0.25]), [1, 3, 8]),
                };
                return outputs;
            },
        },
        {
            name: 'ph_dur',
            message: 'Duration predictor produced no ph_dur output',
            createOutputs: () => createOutputsThrough('linguistic'),
        },
        {
            name: 'pitch_pred',
            message: 'Pitch predictor produced no pitch_pred output',
            createOutputs: () => createOutputsThrough('dur'),
        },
        {
            name: 'mel',
            message: 'Acoustic model produced no mel-spectrogram output',
            createOutputs: () => createOutputsThrough('pitch'),
        },
        {
            name: 'waveform',
            message: 'Vocoder produced no waveform output',
            createOutputs: () => createOutputsThrough('acoustic'),
        },
    ];

    for (const missing of missingOutputCases) {
        it(`throws and disposes tracked tensors when ${missing.name} is missing`, async () => {
            installDiffSingerSessions(missing.createOutputs());

            await expect(runDiffSingerPhrase(DIFFSINGER_REQUEST_ID, diffSingerRequest())).rejects.toThrow(
                missing.message
            );

            expectTensorsDisposed();
        });
    }

    it('lists missing DiffSinger sessions in pipeline order', async () => {
        sessionMocks.getCachedSession.mockReturnValue(undefined);

        await expect(runDiffSingerPhrase(DIFFSINGER_REQUEST_ID, diffSingerRequest())).rejects.toThrow(
            'DiffSinger sessions not loaded: linguistic, dur, pitch, variance, acoustic, vocoder'
        );
        expect(sessionMocks.getOrt).not.toHaveBeenCalled();
    });

    it('names only the missing DiffSinger sessions', async () => {
        const outputs = createSuccessOutputs(false);
        const sessions = new Map<string, { session: OrtInferenceSession }>();
        const runs = {
            linguistic: vi.fn<SessionRun>().mockResolvedValue(outputs.linguistic),
            dur: vi.fn<SessionRun>().mockResolvedValue(outputs.dur),
            variance: vi.fn<SessionRun>().mockResolvedValue(outputs.variance),
            acoustic: vi.fn<SessionRun>().mockResolvedValue(outputs.acoustic),
            vocoder: vi.fn<SessionRun>().mockResolvedValue(outputs.vocoder),
        };
        sessions.set(`${VOICEBANK_ID}/linguistic`, { session: { run: runs.linguistic, release: vi.fn() } });
        sessions.set(`${VOICEBANK_ID}/dur`, { session: { run: runs.dur, release: vi.fn() } });
        sessions.set(`${VOICEBANK_ID}/variance`, { session: { run: runs.variance, release: vi.fn() } });
        sessions.set(`${VOICEBANK_ID}/acoustic`, { session: { run: runs.acoustic, release: vi.fn() } });
        sessions.set('shared/vocoder', { session: { run: runs.vocoder, release: vi.fn() } });
        sessionMocks.getCachedSession.mockImplementation((modelId: string) => sessions.get(modelId));

        await expect(runDiffSingerPhrase(DIFFSINGER_REQUEST_ID, diffSingerRequest())).rejects.toThrow(
            'DiffSinger sessions not loaded: pitch'
        );
    });
});

describe('runKokoroOnnx', () => {
    it('runs Kokoro with typed input tensors, posts progress, and copies the waveform', async () => {
        const waveformData = new Float32Array([0.125, -0.5, 0.25]);
        const waveform = new FakeTensor('float32', waveformData, [1, 3]);
        const run = installKokoroSession({ waveform });
        const inputIds = BigInt64Array.from([1n, 2n, 0n]);
        const style = new Float32Array(256).fill(0.25);

        const audio = await runKokoroOnnx(KOKORO_REQUEST_ID, inputIds, style, 1.25);

        expectProgress(KOKORO_REQUEST_ID, [
            ['Synthesizing speech', 0.2],
            ['Synthesizing speech', 0.95],
        ]);
        expect(sessionMocks.getCachedSession).toHaveBeenCalledWith(KOKORO_MODEL_ARTIFACT.id);
        expect(run).toHaveBeenCalledOnce();

        const feeds = feedsOf(run);
        expect(Object.keys(feeds)).toEqual(['input_ids', 'style', 'speed']);
        expect(feeds.input_ids).toMatchObject({ type: 'int64', dims: [1, 3] });
        expect(feeds.input_ids?.data).toBe(inputIds);
        expect(feeds.style).toMatchObject({ type: 'float32', dims: [1, 256] });
        expect(feeds.style?.data).toBe(style);
        expect(feeds.speed).toMatchObject({ type: 'float32', dims: [1] });
        expect(feeds.speed?.data).toEqual(new Float32Array([1.25]));

        expect(audio).toBeInstanceOf(Float32Array);
        expect(audio).not.toBe(waveformData);
        expect(audio).toEqual(waveformData);
        audio[0] = 99;
        expect(waveformData[0]).toBe(0.125);
        expectTensorsDisposed();
    });

    it.each([
        ['waveform', () => ({ waveform: new FakeTensor('float32', new Float32Array([0.5, -0.25]), [1, 2]) })],
        ['audio', () => ({ audio: new FakeTensor('float32', new Float32Array([0.5, -0.25]), [1, 2]) })],
    ])('accepts the %s output key', async (_key, createOutputs) => {
        installKokoroSession(createOutputs());

        const audio = await runKokoroOnnx(KOKORO_REQUEST_ID, BigInt64Array.from([1n]), new Float32Array(256), 1);

        expect(audio).toEqual(new Float32Array([0.5, -0.25]));
        expectTensorsDisposed();
    });

    it('falls back to the first Kokoro output key', async () => {
        installKokoroSession({ custom: new FakeTensor('float32', new Float32Array([0.5, -0.25]), [1, 2]) });

        const audio = await runKokoroOnnx(KOKORO_REQUEST_ID, BigInt64Array.from([1n]), new Float32Array(256), 1);

        expect(audio).toEqual(new Float32Array([0.5, -0.25]));
        expectTensorsDisposed();
    });

    it('throws when the Kokoro session is not loaded', async () => {
        sessionMocks.getCachedSession.mockReturnValue(undefined);

        await expect(
            runKokoroOnnx(KOKORO_REQUEST_ID, BigInt64Array.from([1n]), new Float32Array(256), 1)
        ).rejects.toThrow(`Kokoro ONNX session not loaded: ${KOKORO_MODEL_ARTIFACT.id}`);
        expect(self.postMessage).not.toHaveBeenCalled();
    });

    it('throws and disposes inputs when Kokoro produces no output', async () => {
        installKokoroSession({});

        await expect(
            runKokoroOnnx(KOKORO_REQUEST_ID, BigInt64Array.from([1n]), new Float32Array(256), 1)
        ).rejects.toThrow('Kokoro ONNX produced no output');
        expectTensorsDisposed();
    });
});
