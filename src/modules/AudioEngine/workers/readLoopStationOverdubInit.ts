import { RECORDING_RING_CONTROL_BYTES } from '#/infra/audioWorklet/recordingRingLayout';

import { overdubPageByteLength, OVERDUB_POLL_MS } from '../models/LoopStationOverdubPages';

import type { OverdubPageOptions, OverdubPreviewInit } from '../models/LoopStationOverdubPages';

type CaptureRing = OverdubPreviewInit['capture'] & { sampleCapacity: number };
type AcceptedOverdubInit = OverdubPreviewInit & { capture: CaptureRing };

export function readLoopStationOverdubInit(data: unknown): AcceptedOverdubInit | undefined {
    if (!isRecord(data) || data.type !== 'init') {
        return undefined;
    }
    const pages = readPages(data.pages);
    const capture = readCapture(data.capture);
    if (!pages || !capture || pages.buffer === capture.sab) {
        return undefined;
    }
    const pcm = readBasePcm(data, pages.period);
    const mix = readMixParameters(data, pages.period);
    if (!pcm || !mix) {
        return undefined;
    }
    return { type: 'init', pages, capture, ...pcm, ...mix };
}

function readPages(value: unknown): OverdubPageOptions | undefined {
    if (!isRecord(value)) {
        return undefined;
    }
    const { buffer, origin, period } = value;
    if (!(buffer instanceof SharedArrayBuffer) || !isFrame(origin) || !isFrame(period) || period === 0) {
        return undefined;
    }
    const bytes = overdubPageByteLength(period);
    return Number.isSafeInteger(bytes) && buffer.byteLength === bytes ? { buffer, origin, period } : undefined;
}

function readCapture(value: unknown): CaptureRing | undefined {
    if (!isRecord(value)) {
        return undefined;
    }
    const { sab, channelCount } = value;
    if (!(sab instanceof SharedArrayBuffer) || (channelCount !== 1 && channelCount !== 2)) {
        return undefined;
    }
    const sampleCapacity = (sab.byteLength - RECORDING_RING_CONTROL_BYTES) / Float32Array.BYTES_PER_ELEMENT;
    if (sampleCapacity <= 0 || sampleCapacity % channelCount !== 0) {
        return undefined;
    }
    return { sab, channelCount, sampleCapacity };
}

function readBasePcm(data: Record<string, unknown>, period: number) {
    const { baseLeft, baseRight } = data;
    return isBaseChannel(baseLeft, period) && isBaseChannel(baseRight, period) ? { baseLeft, baseRight } : undefined;
}

function isBaseChannel(value: unknown, period: number): value is Float32Array<ArrayBuffer> {
    return value instanceof Float32Array && value.buffer instanceof ArrayBuffer && value.length === period;
}

function readMixParameters(data: Record<string, unknown>, period: number) {
    const { compensation, fadeFrames, feedback, sampleRate } = data;
    if (!isFrame(compensation) || !isFrame(fadeFrames) || fadeFrames >= period) {
        return undefined;
    }
    if (!isFrame(sampleRate) || sampleRate === 0 || !Number.isSafeInteger(sampleRate * OVERDUB_POLL_MS)) {
        return undefined;
    }
    if (typeof feedback !== 'number' || !Number.isFinite(feedback) || feedback < 0 || feedback > 1) {
        return undefined;
    }
    return { compensation, fadeFrames, feedback, sampleRate };
}

function isFrame(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object';
}
