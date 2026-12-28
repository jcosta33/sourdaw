/// <reference lib="webworker" />
import { RECORDING_RING_CONTROL_BYTES, RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';

import {
    openOverdubPages,
    OVERDUB_PAGE_FRAMES,
    OVERDUB_POLL_MS,
    overdubControl,
    overdubPosition,
} from '../models/LoopStationOverdubPages';
import { acquireRingChunk } from '../models/RecordingRingChunk';
import { readRecordingPublication } from '../models/RecordingRingProtocol';

import { createOverdubPageWriter } from './loopStationOverdubPageWriter';
import { readLoopStationOverdubInit } from './readLoopStationOverdubInit';

import type { OverdubPreviewInit, OverdubPreviewReply } from '../models/LoopStationOverdubPages';

const MAX_DRAIN_FRAMES = 2_048;

function send(message: OverdubPreviewReply): void {
    self.postMessage(message);
}

function startOverdubPreview(init: NonNullable<ReturnType<typeof readLoopStationOverdubInit>>): void {
    const { sab, channelCount, sampleCapacity } = init.capture;
    const recordingControl = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
    const input = new Float32Array(sab, RECORDING_RING_CONTROL_BYTES, sampleCapacity);
    const { control, positions } = openOverdubPages(init.pages);
    const writer = createOverdubPageWriter(init);
    let readHead = 0;
    let origin: number | null = null;

    function drain(): void {
        if (Atomics.load(control, overdubControl.retired) !== 0) {
            return;
        }
        if (Atomics.load(control, overdubControl.missed) !== 0) {
            send({
                type: 'missed',
                frame: positions[overdubPosition.firstMiss] ?? 0,
                publishedThrough: writer.getPublishedThrough(),
            });
            return;
        }
        try {
            readHead = acquire();
            setTimeout(drain, OVERDUB_POLL_MS);
        } catch (error) {
            send({
                type: 'error',
                reason: error instanceof Error ? error.message : 'Overdub input became unavailable.',
            });
        }
    }

    function acquire(): number {
        const acquired = acquireRingChunk(input, recordingControl, readHead, MAX_DRAIN_FRAMES * channelCount);
        if (acquired.status === 'retry') {
            return readHead;
        }
        if (acquired.status !== 'ok') {
            throw new Error('The live overdub reader lost the recording ring interval.');
        }
        const { chunk, nextReadHead, sampleZeroContextFrame } = acquired;
        if (chunk.byteLength === 0) {
            return readHead;
        }
        origin = requireChunkOrigin(sampleZeroContextFrame, origin, nextReadHead - readHead, channelCount);
        const rawStart = origin + readHead / channelCount;
        const captureFrontier = readRecordingPublication(recordingControl);
        if (readHead === 0 && captureFrontier.status === 'stable') {
            verifyFirstDeadline(
                init,
                rawStart,
                captureFrontier.sampleCount,
                Atomics.load(control, overdubControl.quantum)
            );
        }
        writer.consume(new Float32Array(chunk.buffer), rawStart);
        return nextReadHead;
    }

    function waitForRender(): void {
        if (Atomics.load(control, overdubControl.retired) !== 0) {
            return;
        }
        const quantum = Atomics.load(control, overdubControl.quantum);
        if (quantum <= 0) {
            setTimeout(waitForRender, OVERDUB_POLL_MS);
            return;
        }
        const frameBudget = init.pages.period - init.compensation;
        const reserve = 2 * quantum + OVERDUB_PAGE_FRAMES + Math.ceil((init.sampleRate * OVERDUB_POLL_MS) / 1000);
        if (frameBudget <= reserve) {
            send({ type: 'unavailable', reason: 'deadline-budget', frameBudget, reserve });
            return;
        }
        send({ type: 'ready', renderFrame: positions[overdubPosition.renderReady] ?? 0, frameBudget, reserve });
        drain();
    }

    waitForRender();
}

function requireChunkOrigin(
    sampleZeroContextFrame: number | null,
    origin: number | null,
    sampleCount: number,
    channelCount: 1 | 2
): number {
    if (sampleZeroContextFrame === null || (origin !== null && origin !== sampleZeroContextFrame)) {
        throw new Error('The live overdub input clock changed.');
    }
    if (sampleCount % channelCount !== 0) {
        throw new Error('The live overdub reader received an incomplete audio frame.');
    }
    return sampleZeroContextFrame;
}

function verifyFirstDeadline(init: OverdubPreviewInit, rawStart: number, rawCount: number, quantum: number): void {
    const publishedFrame = rawStart + rawCount / init.capture.channelCount;
    const firstDue = rawStart + init.pages.period - init.compensation;
    if (publishedFrame - quantum > firstDue) {
        throw new Error(
            `Live overdub first needed frame ${firstDue} and input had already advanced to frame ${publishedFrame}.`
        );
    }
}

self.onmessage = (event: MessageEvent<unknown>) => {
    // The dedicated worker receives browser events through the implicit port with no source object.
    if (!event.isTrusted || event.source !== null) {
        return;
    }
    const init = readLoopStationOverdubInit(event.data);
    if (!init) {
        send({ type: 'error', reason: 'The live overdub worker received invalid initialization.' });
        return;
    }
    self.onmessage = null;
    startOverdubPreview(init);
};
