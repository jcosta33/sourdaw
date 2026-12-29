import { type AudioGraphCommandBatch, type NativeHostedParameterTouchReceipt } from '../../models/AudioGraphBackend';

type Receipt = NativeHostedParameterTouchReceipt;
type Applied = Extract<Receipt, { disposition: 'applied' }>;

function nonnegativeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readIdentity(row: Partial<Receipt>) {
    const operation = row.operation;
    if (
        typeof row.instanceId !== 'string' ||
        !nonnegativeInteger(row.generation) ||
        row.generation === 0 ||
        !nonnegativeInteger(row.gesture) ||
        row.gesture === 0 ||
        (operation !== 'acquire' && operation !== 'write' && operation !== 'release')
    ) {
        throw new Error('Native hosted Touch receipt has no valid owner');
    }
    return { instanceId: row.instanceId, generation: row.generation, gesture: row.gesture, operation };
}

function readPlacement(row: Partial<Applied>) {
    if (
        !nonnegativeInteger(row.frame) ||
        !nonnegativeInteger(row.loopWraps) ||
        typeof row.beat !== 'number' ||
        !Number.isFinite(row.beat) ||
        row.beat < 0 ||
        typeof row.sampleRate !== 'number' ||
        !Number.isFinite(row.sampleRate) ||
        row.sampleRate <= 0
    ) {
        throw new Error('Native hosted Touch receipt has no callback placement');
    }
    return { frame: row.frame, loopWraps: row.loopWraps, beat: row.beat, sampleRate: row.sampleRate };
}

function readReceipt(value: unknown): Receipt {
    if (typeof value !== 'object' || value === null) {
        throw new Error('Native hosted Touch receipt is missing');
    }
    const row = value as Partial<Receipt>;
    const identity = readIdentity(row);
    if (row.disposition === 'unobserved' && typeof row.reason === 'string') {
        return { ...identity, disposition: 'unobserved', reason: row.reason };
    }
    if (
        row.disposition === 'refused' &&
        typeof row.reason === 'string' &&
        (row.ownership === 'none' || row.ownership === 'matching' || row.ownership === 'different')
    ) {
        return { ...identity, disposition: 'refused', reason: row.reason, ownership: row.ownership };
    }
    if (row.disposition === 'applied') {
        return { ...identity, disposition: 'applied', ...readPlacement(row) };
    }
    throw new Error('Native hosted Touch receipt has no callback outcome');
}

export function readHostedParameterTouchReceipts(value: unknown, batch: AudioGraphCommandBatch) {
    const requests = batch.commands.filter((command) => command.kind === 'hosted-parameter-touch');
    if (requests.length === 0) {
        return {};
    }
    if (!Array.isArray(value) || value.length !== requests.length) {
        throw new Error('Native hosted Touch request has no matching callback result');
    }
    const receipts = value.map(readReceipt);
    for (const [index, request] of requests.entries()) {
        const receipt = receipts[index];
        if (
            !receipt ||
            receipt.instanceId !== request.instanceId ||
            receipt.generation !== request.generation ||
            receipt.gesture !== request.gesture ||
            receipt.operation !== request.operation
        ) {
            throw new Error('Native hosted Touch callback answered a different request');
        }
    }
    return { hostedParameterTouches: receipts };
}
