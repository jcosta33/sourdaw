import { advanceWorkletFrameClock, createWorkletFrameClock } from '#/infra/audioWorklet/workletFrameClock';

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

import type { OverdubPageOptions } from '../models/LoopStationOverdubPages';

type OutputSpan = {
    blockStart: number;
    left: Float32Array;
    right: Float32Array;
    from: number;
    until: number;
    phase: number;
    partialCycle: number;
};

function isNonnegativeFrame(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isOverdubPageOptions(value: unknown): value is OverdubPageOptions {
    return (
        value !== null &&
        typeof value === 'object' &&
        'buffer' in value &&
        value.buffer instanceof SharedArrayBuffer &&
        'origin' in value &&
        isNonnegativeFrame(value.origin) &&
        'period' in value &&
        isNonnegativeFrame(value.period) &&
        value.period > 0
    );
}

function readOverdubPageOptions(options: unknown): OverdubPageOptions {
    if (
        options === null ||
        typeof options !== 'object' ||
        !('processorOptions' in options) ||
        !isOverdubPageOptions(options.processorOptions)
    ) {
        throw new TypeError('Invalid Loop Station overdub page options.');
    }
    return options.processorOptions;
}

class LoopStationOverdubProcessor extends AudioWorkletProcessor {
    private readonly pages: OverdubPageOptions;
    private readonly views: ReturnType<typeof openOverdubPages>;
    private readonly span: OutputSpan;
    private firstDue: number | undefined;
    private readonly clock = createWorkletFrameClock();

    constructor(...args: unknown[]) {
        super();
        this.pages = readOverdubPageOptions(args[0]);
        this.views = openOverdubPages(this.pages);
        this.span = {
            blockStart: 0,
            left: new Float32Array(0),
            right: new Float32Array(0),
            from: 0,
            until: 0,
            phase: 0,
            partialCycle: -1,
        };
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        const { control, positions } = this.views;
        if (Atomics.load(control, overdubControl.retired) !== 0) {
            return false;
        }
        const left = outputs[0]?.[0];
        const right = outputs[0]?.[1];
        const span = this.span;
        if (!left || !right) {
            return true;
        }
        const blockStart = this.advanceClock(left.length);
        if (Atomics.load(control, overdubControl.quantum) === 0) {
            positions[overdubPosition.renderReady] = blockStart;
            Atomics.store(control, overdubControl.quantum, left.length);
        }
        if (Atomics.load(control, overdubControl.started) === 0) {
            return true;
        }
        if (this.firstDue === undefined) {
            const firstDue = positions[overdubPosition.firstDue] ?? Infinity;
            if (firstDue < blockStart) {
                // This deadline elapsed before the worker made the first page visible to the renderer.
                if (firstDue < this.finishFrame() + this.pages.period) {
                    this.recordMiss(firstDue);
                }
                return false;
            }
            this.firstDue = firstDue;
        }
        span.blockStart = blockStart;
        this.render(span, left, right, this.firstDue);
        return true;
    }

    private advanceClock(quantumFrames: number): number {
        const clock = this.clock;
        const blockStart = advanceWorkletFrameClock(clock, currentFrame, quantumFrames);
        if (clock.corrected) {
            Atomics.store(this.views.control, overdubControl.correctedQuanta, clock.correctedQuanta);
        }
        return blockStart;
    }

    private render(span: OutputSpan, left: Float32Array, right: Float32Array, firstDue: number): void {
        const { blockStart } = span;
        const { origin, period } = this.pages;
        const finish = this.finishFrame();
        span.left = left;
        span.right = right;
        span.partialCycle = this.partialCycle(finish);
        for (let index = Math.max(0, firstDue - blockStart); index < left.length;) {
            const frame = blockStart + index;
            const relative = frame - origin;
            const cycle = Math.floor(relative / period);
            const phase = overdubPositivePhase(relative, period);
            const pageEnd = Math.min(period, (Math.floor(phase / OVERDUB_PAGE_FRAMES) + 1) * OVERDUB_PAGE_FRAMES);
            span.phase = phase;
            span.from = index;
            span.until = Math.min(left.length, index + pageEnd - phase);
            if (!this.copyPage(span, cycle)) {
                if (frame < finish + period) {
                    this.recordMiss(frame);
                }
                this.copyPrevious(span, cycle);
            }
            index = span.until;
        }
    }

    private finishFrame(): number {
        const { control, positions } = this.views;
        if (Atomics.load(control, overdubControl.finished) === 0) {
            return Infinity;
        }
        return positions[overdubPosition.finish] ?? Infinity;
    }

    private partialCycle(finish: number): number {
        const { origin, period } = this.pages;
        const relative = finish - origin;
        if (!Number.isFinite(relative) || relative % period === 0) {
            return -1;
        }
        return Math.floor(relative / period) + 1;
    }

    private copyPrevious(span: OutputSpan, cycle: number): void {
        const current = this.availableCycle(span.phase, cycle);
        const previous = cycle > 0 ? this.availableCycle(span.phase, cycle - 1) : -1;
        const newest = Math.max(current, previous);
        if (newest >= 0 && this.copyPage(span, newest)) {
            return;
        }
        span.left.fill(0, span.from, span.until);
        span.right.fill(0, span.from, span.until);
    }

    private availableCycle(phase: number, byCycle: number): number {
        const { positions, versions, pagesPerBank } = this.views;
        const slot = overdubPageSlot(byCycle, phase, pagesPerBank);
        const version = Atomics.load(versions, slot);
        if ((version & 1) !== 0) {
            return -1;
        }
        const cycle = (positions[overdubEpochIndex(slot)] ?? 0) - 1;
        return cycle <= byCycle && Atomics.load(versions, slot) === version ? cycle : -1;
    }

    private copyPage(span: OutputSpan, cycle: number): boolean {
        const { pcm, positions, versions, pagesPerBank } = this.views;
        const slot = overdubPageSlot(cycle, span.phase, pagesPerBank);
        const version = Atomics.load(versions, slot);
        const publishedCycle = (positions[overdubEpochIndex(slot)] ?? 0) - 1;
        if ((version & 1) !== 0 || publishedCycle !== cycle) {
            return false;
        }
        const pcmStart = overdubPcmOffset(cycle, span.phase, this.pages.period);
        let sample = pcmStart + (cycle === span.partialCycle ? 2 : 0);
        for (let index = span.from; index < span.until; index++) {
            span.left[index] = pcm[sample] ?? 0;
            span.right[index] = pcm[sample + 1] ?? 0;
            sample += 4;
        }
        return Atomics.load(versions, slot) === version;
    }

    private recordMiss(frame: number): void {
        const { control, positions } = this.views;
        if (Atomics.load(control, overdubControl.missed) === 0) {
            positions[overdubPosition.firstMiss] = frame;
            Atomics.store(control, overdubControl.missed, 1);
        }
    }
}

registerProcessor('loop-station-overdub-preview', LoopStationOverdubProcessor);
