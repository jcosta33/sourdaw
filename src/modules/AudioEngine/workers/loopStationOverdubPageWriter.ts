import {
    openOverdubPages,
    OVERDUB_PAGE_FRAMES,
    overdubControl,
    overdubEpochIndex,
    overdubPageSlot,
    overdubPcmOffset,
    overdubPosition,
    overdubPositivePhase,
} from '../models/LoopStationOverdubPages';

import type { OverdubPreviewInit } from '../models/LoopStationOverdubPages';

type DestinationPage = { cycle: number; phase: number; end: number };

export function createOverdubPageWriter(init: OverdubPreviewInit) {
    const { pages, baseLeft, baseRight, compensation, feedback, fadeFrames, capture } = init;
    const { origin, period } = pages;
    const { control, positions, versions, pcm, pagesPerBank } = openOverdubPages(pages);
    const lastLeft = baseLeft.slice();
    const lastRight = baseRight.slice();
    const staging = new Float32Array(OVERDUB_PAGE_FRAMES * 4);
    const stereo = { baseLeft, baseRight, lastLeft, lastRight };
    let current: DestinationPage | null = null;
    let fullFromCycle: number | undefined;
    let publishedThrough = 0;

    function publish(): void {
        if (!current) {
            return;
        }
        const { cycle, phase, end } = current;
        const slot = overdubPageSlot(cycle, phase, pagesPerBank);
        const offset = overdubPcmOffset(cycle, phase, period);
        Atomics.add(versions, slot, 1);
        pcm.set(staging.subarray(0, (end - phase) * 4), offset);
        positions[overdubEpochIndex(slot)] = cycle + 1;
        Atomics.add(versions, slot, 1);
        publishedThrough = origin + cycle * period + end;
        current = null;
    }

    function mix(frame: number, left: number, right: number): void {
        const relative = frame - origin;
        const phase = overdubPositivePhase(relative, period);
        const cycle = Math.floor(relative / period);
        const page = current ?? stagePage({ cycle, phase, period, staging, stereo });
        current = page;

        const distance = Math.min(phase, period - 1 - phase);
        const taper = distance < fadeFrames ? distance / fadeFrames : 1;
        const previousLeft = lastLeft[phase] ?? 0;
        const previousRight = lastRight[phase] ?? 0;
        const wetLeft = left * taper;
        const wetRight = right * taper;
        const applyFeedback = fullFromCycle !== undefined && cycle - 1 >= fullFromCycle;
        const gain = applyFeedback ? feedback : 1;
        const nextLeft = Math.fround(previousLeft * gain + wetLeft);
        const nextRight = Math.fround(previousRight * gain + wetRight);
        const partialLeft = Math.fround(previousLeft + wetLeft);
        const partialRight = Math.fround(previousRight + wetRight);
        const offset = (phase - page.phase) * 4;
        staging[offset] = nextLeft - (baseLeft[phase] ?? 0);
        staging[offset + 1] = nextRight - (baseRight[phase] ?? 0);
        staging[offset + 2] = partialLeft - (baseLeft[phase] ?? 0);
        staging[offset + 3] = partialRight - (baseRight[phase] ?? 0);
        lastLeft[phase] = nextLeft;
        lastRight[phase] = nextRight;
        if (phase + 1 === page.end) {
            publish();
        }
    }

    function consume(samples: Float32Array, rawStart: number): void {
        const { channelCount } = capture;
        const logicalStart = rawStart - compensation;
        const firstTarget = logicalStart + period;
        if (fullFromCycle === undefined) {
            fullFromCycle = Math.ceil((logicalStart - origin) / period);
            positions[overdubPosition.firstDue] = firstTarget;
            Atomics.store(control, overdubControl.started, 1);
        }
        const end = readFinishFrame(control, positions);
        for (let index = 0; index < samples.length; index += channelCount) {
            const logical = logicalStart + index / channelCount;
            if (logical >= end) {
                break;
            }
            const left = samples[index] ?? 0;
            const right = channelCount === 2 ? (samples[index + 1] ?? 0) : left;
            mix(logical + period, left, right);
        }
        if (logicalStart + samples.length / channelCount >= end) {
            publish();
        }
    }

    return { consume, getPublishedThrough: () => publishedThrough };
}

type PageStaging = {
    cycle: number;
    phase: number;
    period: number;
    staging: Float32Array;
    stereo: { baseLeft: Float32Array; baseRight: Float32Array; lastLeft: Float32Array; lastRight: Float32Array };
};

function stagePage({ cycle, phase, period, staging, stereo }: PageStaging): DestinationPage {
    const { baseLeft, baseRight, lastLeft, lastRight } = stereo;
    const pagePhase = Math.floor(phase / OVERDUB_PAGE_FRAMES) * OVERDUB_PAGE_FRAMES;
    const end = Math.min(pagePhase + OVERDUB_PAGE_FRAMES, period);
    for (let index = pagePhase; index < end; index++) {
        const offset = (index - pagePhase) * 4;
        const left = (lastLeft[index] ?? 0) - (baseLeft[index] ?? 0);
        const right = (lastRight[index] ?? 0) - (baseRight[index] ?? 0);
        staging[offset] = left;
        staging[offset + 1] = right;
        staging[offset + 2] = left;
        staging[offset + 3] = right;
    }
    return { cycle, phase: pagePhase, end };
}

function readFinishFrame(control: Int32Array, positions: Float64Array): number {
    if (Atomics.load(control, overdubControl.finished) === 0) {
        return Infinity;
    }
    return positions[overdubPosition.finish] ?? Infinity;
}
