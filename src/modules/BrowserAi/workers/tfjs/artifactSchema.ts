import { type DdspSettings, type DdspStoredArtifact } from '../../models/InferenceRequest';

export type TfjsWorkerTensor = {
    data: () => Promise<ArrayLike<number>>;
    dispose: () => void;
    dtype: string;
    shape: readonly number[];
};

export type TfjsModelArtifacts = {
    convertedBy?: string;
    format?: string;
    generatedBy?: string;
    modelTopology: Record<string, unknown>;
    weightData: ArrayBuffer;
    weightSpecs: WeightSpec[];
};

export type TfjsWorkerModel = {
    dispose: () => void;
    predict: (
        feeds: Record<string, TfjsWorkerTensor>
    ) => TfjsWorkerTensor | TfjsWorkerTensor[] | Record<string, TfjsWorkerTensor>;
};

export type TfjsWorkerRuntime = {
    getBackend: () => string;
    loadGraphModel: (handler: { load: () => Promise<TfjsModelArtifacts> }) => Promise<TfjsWorkerModel>;
    tensor1d: (values: Float32Array) => TfjsWorkerTensor;
};

export type WeightSpec = {
    dtype: 'float32' | 'int32' | 'bool' | 'complex64' | 'string';
    name: string;
    quantization?: { dtype: 'uint8' | 'uint16'; min: number; scale: number };
    shape: number[];
};

export type ModelJson = {
    convertedBy?: string;
    format?: string;
    generatedBy?: string;
    modelTopology: Record<string, unknown>;
    weightsManifest: Array<{ paths: string[]; weights: WeightSpec[] }>;
};

const REQUIRED_ARTIFACT_PATHS = ['model.json', 'group1-shard1of1.bin', 'settings.json'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeJson(bytes: ArrayBuffer, label: string): unknown {
    try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    } catch (error) {
        throw new Error(`DDSP ${label} is not valid UTF-8 JSON`, { cause: error });
    }
}

function finiteNumber(record: Record<string, unknown>, field: keyof DdspSettings): number {
    const value = record[field];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new TypeError(`DDSP settings omit a finite ${field}`);
    }
    return value;
}

export function parseSettings(bytes: ArrayBuffer): DdspSettings {
    const value = decodeJson(bytes, 'settings.json');
    if (!isRecord(value)) {
        throw new TypeError('DDSP settings.json must contain an object');
    }
    const settings: DdspSettings = {
        averageMaxLoudness: finiteNumber(value, 'averageMaxLoudness'),
        loudnessThreshold: finiteNumber(value, 'loudnessThreshold'),
        meanLoudness: finiteNumber(value, 'meanLoudness'),
        meanPitch: finiteNumber(value, 'meanPitch'),
        modelMaxFrameLength: finiteNumber(value, 'modelMaxFrameLength'),
        postGain: finiteNumber(value, 'postGain'),
    };
    if (!Number.isSafeInteger(settings.modelMaxFrameLength) || settings.modelMaxFrameLength <= 0) {
        throw new Error('DDSP settings omit a positive integer modelMaxFrameLength');
    }
    if (settings.postGain <= 0) {
        throw new Error('DDSP settings omit a positive postGain');
    }
    return settings;
}

function isWeightDtype(value: string): value is WeightSpec['dtype'] {
    return value === 'float32' || value === 'int32' || value === 'bool' || value === 'complex64' || value === 'string';
}

function parseWeightDtype(value: unknown): WeightSpec['dtype'] {
    if (typeof value !== 'string' || !isWeightDtype(value)) {
        throw new Error(`DDSP model.json contains an unsupported weight dtype: ${String(value)}`);
    }
    return value;
}

function parseWeightShape(shape: unknown[]): number[] {
    const parsed: number[] = [];
    for (const dimension of shape) {
        if (typeof dimension !== 'number' || !Number.isSafeInteger(dimension) || dimension < 0) {
            throw new Error('DDSP model.json contains an invalid weight shape');
        }
        parsed.push(dimension);
    }
    return parsed;
}

function parseWeightQuantization(value: unknown): WeightSpec['quantization'] {
    if (value === undefined) {
        return undefined;
    }
    if (!isRecord(value)) {
        throw new Error('DDSP model.json contains invalid weight quantization');
    }
    const { dtype, min, scale } = value;
    if (
        (dtype !== 'uint8' && dtype !== 'uint16') ||
        typeof min !== 'number' ||
        !Number.isFinite(min) ||
        typeof scale !== 'number' ||
        !Number.isFinite(scale)
    ) {
        throw new Error('DDSP model.json contains invalid weight quantization');
    }
    return { dtype, min, scale };
}

function parseWeightSpec(value: unknown): WeightSpec {
    if (!isRecord(value) || typeof value.name !== 'string' || value.name.length === 0 || !Array.isArray(value.shape)) {
        throw new Error('DDSP model.json contains an invalid weight specification');
    }
    const spec: WeightSpec = {
        name: value.name,
        dtype: parseWeightDtype(value.dtype),
        shape: parseWeightShape(value.shape),
    };
    const quantization = parseWeightQuantization(value.quantization);
    if (quantization !== undefined) {
        spec.quantization = quantization;
    }
    return spec;
}

function optionalModelString(
    value: Record<string, unknown>,
    field: 'convertedBy' | 'format' | 'generatedBy'
): string | undefined {
    const candidate = value[field];
    if (candidate !== undefined && typeof candidate !== 'string') {
        throw new Error(`DDSP model.json contains an invalid ${field}`);
    }
    return candidate;
}

function assignOptionalModelMetadata(value: Record<string, unknown>, modelJson: ModelJson): void {
    const convertedBy = optionalModelString(value, 'convertedBy');
    if (convertedBy !== undefined) {
        modelJson.convertedBy = convertedBy;
    }
    const format = optionalModelString(value, 'format');
    if (format !== undefined) {
        modelJson.format = format;
    }
    const generatedBy = optionalModelString(value, 'generatedBy');
    if (generatedBy !== undefined) {
        modelJson.generatedBy = generatedBy;
    }
}

export function parseModelJson(bytes: ArrayBuffer): ModelJson {
    const value = decodeJson(bytes, 'model.json');
    if (!isRecord(value) || !isRecord(value.modelTopology) || !Array.isArray(value.weightsManifest)) {
        throw new Error('DDSP model.json omits GraphModel topology or weights');
    }
    const weightsManifest = value.weightsManifest.map((group) => {
        if (
            !isRecord(group) ||
            !Array.isArray(group.paths) ||
            !group.paths.every((path) => typeof path === 'string') ||
            !Array.isArray(group.weights)
        ) {
            throw new Error('DDSP model.json contains an invalid weights manifest');
        }
        return { paths: [...group.paths], weights: group.weights.map(parseWeightSpec) };
    });
    const shardPaths = weightsManifest.flatMap(({ paths }) => paths);
    if (shardPaths.length !== 1 || shardPaths[0] !== 'group1-shard1of1.bin') {
        throw new Error('DDSP model.json does not reference the pinned weight shard');
    }
    const modelJson: ModelJson = { modelTopology: value.modelTopology, weightsManifest };
    assignOptionalModelMetadata(value, modelJson);
    return modelJson;
}

export function validateArtifactSet(artifacts: readonly DdspStoredArtifact[]): void {
    const paths = artifacts.map(({ path }) => path);
    if (
        paths.length !== REQUIRED_ARTIFACT_PATHS.length ||
        new Set(paths).size !== paths.length ||
        !REQUIRED_ARTIFACT_PATHS.every((path) => paths.includes(path))
    ) {
        throw new Error('DDSP artifact manifest is incomplete');
    }
    for (const artifact of artifacts) {
        if (!Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes <= 0) {
            throw new Error(`DDSP artifact size is invalid: ${artifact.path}`);
        }
        if (!/^[0-9a-f]{64}$/u.test(artifact.sha256)) {
            throw new Error(`DDSP artifact digest is invalid: ${artifact.path}`);
        }
    }
}

export function collectPredictionTensors(
    prediction: TfjsWorkerTensor | TfjsWorkerTensor[] | Record<string, TfjsWorkerTensor>
): { tensors: TfjsWorkerTensor[]; valid: boolean } {
    const isTensor = (value: unknown): value is TfjsWorkerTensor =>
        typeof value === 'object' && value !== null && typeof Reflect.get(value, 'data') === 'function';
    if (isTensor(prediction)) {
        return { tensors: [prediction], valid: true };
    }
    const candidates: unknown[] = Array.isArray(prediction) ? prediction : Object.values(prediction);
    const tensors: TfjsWorkerTensor[] = [];
    let valid = true;
    for (const candidate of candidates) {
        if (!isTensor(candidate)) {
            valid = false;
            continue;
        }
        tensors.push(candidate);
    }
    return { tensors, valid };
}

export function validateOutputShape(tensor: TfjsWorkerTensor, valueCount: number): void {
    const shape = tensor.shape;
    const supported =
        (shape.length === 1 && shape[0] !== undefined && shape[0] > 0) ||
        (shape.length === 2 && shape[0] === 1 && shape[1] !== undefined && shape[1] > 0);
    const elementCount = shape.reduce((product, dimension) => product * dimension, 1);
    if (tensor.dtype !== 'float32' || !supported || elementCount !== valueCount) {
        throw new Error('DDSP model returned an invalid audio tensor');
    }
}
