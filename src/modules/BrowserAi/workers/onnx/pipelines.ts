import { type TensorData, type WorkerRequest, type WorkerResponse } from '../../models/InferenceRequest';
import { KOKORO_MODEL_ARTIFACT } from '../../models/KokoroArtifactManifest';

import { getCachedSession, getOrt, type OrtInferenceSession, type OrtModule, type OrtTensor } from './sessions';

export function tensorDataToOrt(ort: OrtModule, td: TensorData): OrtTensor {
    let type: 'float32' | 'int64' | 'int32' | 'bool' = 'float32';
    if (td.type === 'int64') {
        type = 'int64';
    } else if (td.type === 'int32') {
        type = 'int32';
    } else if (td.type === 'bool') {
        type = 'bool';
    }
    return new ort.Tensor(type, td.data, td.dims);
}

export function mapOrtOutputsToTensorData(outputs: Record<string, OrtTensor>): Record<string, TensorData> {
    const resultOutputs: Record<string, TensorData> = {};
    for (const [key, val] of Object.entries(outputs)) {
        let dataType: TensorData['type'] = 'float32';
        if (val.data instanceof BigInt64Array) {
            dataType = 'int64';
        } else if (val.data instanceof Int32Array) {
            dataType = 'int32';
        } else if (val.data instanceof Uint8Array) {
            dataType = 'bool';
        }
        resultOutputs[key] = { data: val.data, dims: val.dims, type: dataType };
    }
    return resultOutputs;
}

type DiffSingerSessions = {
    linguistic: OrtInferenceSession;
    dur: OrtInferenceSession;
    pitch: OrtInferenceSession;
    variance: OrtInferenceSession;
    acoustic: OrtInferenceSession;
    vocoder: OrtInferenceSession;
};

type DiffSingerPhraseRequest = Extract<WorkerRequest, { type: 'run-diffsinger-phrase' }>;

type DiffSingerStage = {
    ort: OrtModule;
    params: DiffSingerPhraseRequest;
    sessions: DiffSingerSessions;
    post: (stage: string, progress: number) => void;
    track: <TTensor extends OrtTensor>(tensor: TTensor) => TTensor;
    trackOutputs: (outputs: Record<string, OrtTensor>) => Record<string, OrtTensor>;
};

type DiffSingerInputs = {
    tokens: OrtTensor;
    encoderOut: OrtTensor;
    xMasks: OrtTensor;
    noteMidi: OrtTensor;
    noteDur: OrtTensor;
    phDur: OrtTensor;
};

type DiffSingerExpression = {
    pitchPred: OrtTensor;
    steps: OrtTensor;
    energyPred?: OrtTensor;
    breathinessPred?: OrtTensor;
};

/**
 * Broadcast a 256-dim speaker embedding to [1, nFrames, 256] for acoustic/pitch/variance models.
 * DiffSinger models expect a per-frame speaker embedding; we tile the single 256-dim vector.
 */
function broadcastSpkEmbed(ort: OrtModule, embed: Float32Array, nFrames: number): OrtTensor {
    const tiled = new Float32Array(nFrames * 256);
    for (let freq = 0; freq < nFrames; freq++) {
        tiled.set(embed, freq * 256);
    }
    return new ort.Tensor('float32', tiled, [1, nFrames, 256]);
}

async function runLinguisticAndDurationStage(stage: DiffSingerStage): Promise<DiffSingerInputs> {
    const { ort, params, sessions, post, track, trackOutputs } = stage;

    post('Encoding phonemes', 0.05);
    const nTokens = params.tokenIds.length;
    const nWords = params.wordDiv.length;

    const tokens = track(new ort.Tensor('int64', BigInt64Array.from(params.tokenIds.map(BigInt)), [1, nTokens]));
    const wordDiv = track(new ort.Tensor('int64', BigInt64Array.from(params.wordDiv.map(BigInt)), [1, nWords]));
    const wordDur = track(new ort.Tensor('int64', BigInt64Array.from(params.wordDur.map(BigInt)), [1, nWords]));

    const linguisticOut = trackOutputs(await sessions.linguistic.run({ tokens, word_div: wordDiv, word_dur: wordDur }));
    const encoderOut = linguisticOut.encoder_out;
    if (!encoderOut) {
        throw new Error('Linguistic encoder produced no encoder_out output');
    }
    const xMasks = linguisticOut.x_masks;
    if (!xMasks) {
        throw new Error('Linguistic encoder produced no x_masks output');
    }
    post('Encoding phonemes', 0.15);

    post('Predicting durations', 0.2);
    const noteMidi = track(new ort.Tensor('float32', params.noteMidi, [1, params.noteMidi.length]));
    const noteDur = track(new ort.Tensor('int64', params.noteDur, [1, params.noteDur.length]));

    const durFeeds: Record<string, OrtTensor> = {
        encoder_out: encoderOut,
        x_masks: xMasks,
        note_midi: noteMidi,
        note_dur: noteDur,
    };
    if (params.speakerEmbed) {
        durFeeds.spk_embed = track(broadcastSpkEmbed(ort, params.speakerEmbed, nTokens));
    }

    const durOut = trackOutputs(await sessions.dur.run(durFeeds));
    const phDur = durOut.ph_dur;
    if (!phDur) {
        throw new Error('Duration predictor produced no ph_dur output');
    }
    post('Predicting durations', 0.3);

    return { tokens, encoderOut, xMasks, noteMidi, noteDur, phDur };
}

async function runPitchAndVarianceStage(
    stage: DiffSingerStage,
    inputs: DiffSingerInputs
): Promise<DiffSingerExpression> {
    const { ort, params, sessions, post, track, trackOutputs } = stage;
    const { encoderOut, xMasks, noteMidi, noteDur, phDur } = inputs;
    const nTokens = params.tokenIds.length;

    post('Predicting pitch', 0.35);
    const pitchPlaceholder = track(
        new ort.Tensor('float32', new Float32Array(params.durationFrames), [1, params.durationFrames])
    );
    // retake = all true → predict all tokens fresh (not retaining any previous pitch)
    const retakePitch = track(new ort.Tensor('bool', new Uint8Array(nTokens).fill(1), [1, nTokens]));
    const steps = track(new ort.Tensor('int64', BigInt64Array.from([BigInt(params.steps)]), [1]));

    const pitchFeeds: Record<string, OrtTensor> = {
        encoder_out: encoderOut,
        ph_dur: phDur,
        note_midi: noteMidi,
        note_dur: noteDur,
        pitch: pitchPlaceholder,
        retake: retakePitch,
        steps,
    };
    if (params.speakerEmbed) {
        pitchFeeds.spk_embed = track(broadcastSpkEmbed(ort, params.speakerEmbed, params.durationFrames));
    }

    const pitchOut = trackOutputs(await sessions.pitch.run(pitchFeeds));
    const pitchPred = pitchOut.pitch_pred;
    if (!pitchPred) {
        throw new Error('Pitch predictor produced no pitch_pred output');
    }
    post('Predicting pitch', 0.5);

    post('Predicting expression', 0.55);
    const retakeVariance = track(new ort.Tensor('bool', new Uint8Array(nTokens).fill(1), [1, nTokens]));
    const varianceFeeds: Record<string, OrtTensor> = {
        encoder_out: encoderOut,
        x_masks: xMasks,
        ph_dur: phDur,
        pitch: pitchPred,
        retake: retakeVariance,
        steps,
    };
    if (params.speakerEmbed) {
        varianceFeeds.spk_embed = track(broadcastSpkEmbed(ort, params.speakerEmbed, params.durationFrames));
    }

    const varianceOut = trackOutputs(await sessions.variance.run(varianceFeeds));
    const energyPred = varianceOut.energy_pred;
    const breathinessPred = varianceOut.breathiness_pred;
    post('Predicting expression', 0.65);

    return { pitchPred, steps, energyPred, breathinessPred };
}

async function runAcousticAndVocoderStage(
    stage: DiffSingerStage,
    inputs: DiffSingerInputs,
    expression: DiffSingerExpression
): Promise<Float32Array> {
    const { ort, params, sessions, post, track, trackOutputs } = stage;
    const { tokens, phDur } = inputs;
    const { pitchPred, steps, energyPred, breathinessPred } = expression;

    post('Rendering mel-spectrogram', 0.68);
    const depthTensor = track(new ort.Tensor('float32', new Float32Array([params.depth]), [1]));

    const acousticFeeds: Record<string, OrtTensor> = {
        tokens,
        durations: phDur,
        f0: pitchPred,
        depth: depthTensor,
        steps,
    };
    if (energyPred) {
        acousticFeeds.energy = energyPred;
    }
    if (breathinessPred) {
        acousticFeeds.breathiness = breathinessPred;
    }
    if (params.speakerEmbed) {
        acousticFeeds.spk_embed = track(broadcastSpkEmbed(ort, params.speakerEmbed, params.durationFrames));
    }

    // The acoustic model runs all diffusion steps internally via the `steps` tensor.
    const acousticOut = trackOutputs(await sessions.acoustic.run(acousticFeeds));
    // Key may vary by ONNX export ('mel' is conventional, but some exports use other names)
    const mel = acousticOut.mel ?? Object.values(acousticOut)[0];
    if (!mel) {
        throw new Error('Acoustic model produced no mel-spectrogram output');
    }
    post('Rendering mel-spectrogram', 0.82);

    post('Running vocoder', 0.87);
    const vocoderOut = trackOutputs(
        await sessions.vocoder.run({
            mel,
            f0: pitchPred,
        })
    );
    const waveform = vocoderOut.waveform;
    post('Running vocoder', 0.98);

    if (!waveform) {
        throw new Error('Vocoder produced no waveform output');
    }
    return new Float32Array(waveform.data as Float32Array);
}

/**
 * Run the full DiffSinger browser SVS pipeline.
 * Steps: linguistic → duration → pitch → variance → acoustic (diffusion) → vocoder
 */
async function runDiffSingerPipeline(
    requestId: string,
    sessions: DiffSingerSessions,
    ort: OrtModule,
    params: DiffSingerPhraseRequest
): Promise<Float32Array> {
    const post = (stage: string, progress: number): void => {
        const msg: WorkerResponse = { type: 'inference-progress', requestId, stage, progress };
        self.postMessage(msg);
    };

    // Every tensor we construct or receive from session.run() owns a GPU/WASM
    // allocation. Track them all and dispose in the finally so no stage's
    // intermediate outputs leak across renders. The returned waveform is copied
    // into a fresh Float32Array before disposal, so disposing it here is safe.
    const tracked = new Set<OrtTensor>();
    const track = <TTensor extends OrtTensor>(t: TTensor): TTensor => {
        tracked.add(t);
        return t;
    };
    const trackOutputs = (outputs: Record<string, OrtTensor>): Record<string, OrtTensor> => {
        for (const t of Object.values(outputs)) {
            tracked.add(t);
        }
        return outputs;
    };
    const stage: DiffSingerStage = { ort, params, sessions, post, track, trackOutputs };
    try {
        const inputs = await runLinguisticAndDurationStage(stage);
        const expression = await runPitchAndVarianceStage(stage, inputs);
        return await runAcousticAndVocoderStage(stage, inputs, expression);
    } finally {
        for (const t of tracked) {
            t.dispose?.();
        }
    }
}

function getDiffSingerSession(voicebankId: string, key: string): OrtInferenceSession | undefined {
    return getCachedSession(`${voicebankId}/${key}`)?.session;
}

function requireDiffSingerSessions(voicebankId: string): DiffSingerSessions {
    const linguistic = getDiffSingerSession(voicebankId, 'linguistic');
    const dur = getDiffSingerSession(voicebankId, 'dur');
    const pitch = getDiffSingerSession(voicebankId, 'pitch');
    const variance = getDiffSingerSession(voicebankId, 'variance');
    const acoustic = getDiffSingerSession(voicebankId, 'acoustic');
    const vocoder = getCachedSession('shared/vocoder')?.session;
    if (!linguistic || !dur || !pitch || !variance || !acoustic || !vocoder) {
        const missing = (
            [
                ['linguistic', linguistic],
                ['dur', dur],
                ['pitch', pitch],
                ['variance', variance],
                ['acoustic', acoustic],
                ['vocoder', vocoder],
            ] as const
        )
            .filter(([, state]) => !state)
            .map(([name]) => name)
            .join(', ');
        throw new Error(`DiffSinger sessions not loaded: ${missing}`);
    }
    return { linguistic, dur, pitch, variance, acoustic, vocoder };
}

export async function runDiffSingerPhrase(requestId: string, params: DiffSingerPhraseRequest): Promise<Float32Array> {
    const sessions = requireDiffSingerSessions(params.voicebankId);
    const ort = await getOrt();
    return runDiffSingerPipeline(requestId, sessions, ort, params);
}

const KOKORO_SESSION_ID = KOKORO_MODEL_ARTIFACT.id;

/**
 * Run Kokoro TTS inference using the pre-loaded ONNX session.
 * Inputs are prepared on the main thread (tokenization + voice embedding selection)
 * and transferred to this worker as typed arrays.
 *
 * Model inputs:
 *   input_ids  int64[1, seq_len]  — phoneme token IDs with 0-padding at both ends
 *   style      float32[1, 256]    — voice style embedding (indexed by token count)
 *   speed      float32[1]         — speed multiplier
 *
 * Output: float32 audio at 24 kHz.
 */
export async function runKokoroOnnx(
    requestId: string,
    inputIds: BigInt64Array,
    style: Float32Array,
    speed: number
): Promise<Float32Array> {
    const ort = await getOrt();
    const session = getCachedSession(KOKORO_SESSION_ID)?.session;
    if (!session) {
        throw new Error(`Kokoro ONNX session not loaded: ${KOKORO_SESSION_ID}`);
    }

    const post = (stage: string, progress: number): void => {
        const msg: WorkerResponse = { type: 'inference-progress', requestId, stage, progress };
        self.postMessage(msg);
    };

    post('Synthesizing speech', 0.2);

    const seqLen = inputIds.length;
    const inputIdsTensor = new ort.Tensor('int64', inputIds, [1, seqLen]);
    const styleTensor = new ort.Tensor('float32', style, [1, 256]);
    const speedTensor = new ort.Tensor('float32', new Float32Array([speed]), [1]);

    // Track input + output tensors and dispose them after copying the audio out,
    // so each Kokoro inference does not leak its GPU/WASM tensor allocations.
    const tracked = new Set<OrtTensor>([inputIdsTensor, styleTensor, speedTensor]);
    try {
        const outputs = await session.run({
            input_ids: inputIdsTensor,
            style: styleTensor,
            speed: speedTensor,
        });
        for (const t of Object.values(outputs)) {
            tracked.add(t);
        }

        post('Synthesizing speech', 0.95);

        // The model outputs a waveform tensor — key may vary by export
        const waveform = outputs.waveform ?? outputs.audio ?? Object.values(outputs)[0];
        if (!waveform) {
            throw new Error('Kokoro ONNX produced no output');
        }

        return new Float32Array(waveform.data as Float32Array);
    } finally {
        for (const t of tracked) {
            t.dispose?.();
        }
    }
}
