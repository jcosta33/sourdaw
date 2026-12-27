import type { LevainQueued } from './levainProcessorMessages';
import type { LevainOutput, LevainRenderOutput } from './levainRenderOutput';

type LevainQueueDispatch = (message: LevainQueued) => void;

/**
 * The scheduled event queue: sorted by sampleFrame with posting order kept
 * within a frame, drained through an in-place read index, and compacted in
 * place (allocating nothing) when queued notes or stored controllers are
 * discarded. The dispatch callback is installed once at construction.
 */
export class LevainEventQueue {
    queue: LevainQueued[] = [];
    head = 0;
    private readonly dispatch: LevainQueueDispatch;

    constructor(dispatch: LevainQueueDispatch) {
        this.dispatch = dispatch;
    }

    enqueue(msg: LevainQueued): void {
        let lo = this.head;
        let hi = this.queue.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            const midMsg = this.queue[mid];
            if (midMsg && midMsg.sampleFrame <= msg.sampleFrame) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        this.queue.splice(lo, 0, msg);
    }

    discardQueuedNotes(): void {
        let retained = 0;
        for (let index = this.head; index < this.queue.length; index++) {
            const queued = this.queue[index];
            if (queued?.type === 'cc') {
                this.queue[retained] = queued;
                retained++;
            }
        }
        this.queue.length = retained;
        this.head = 0;
    }

    /** Drop every queued controller move stored playback posted, compacting in place (no allocation). */
    discardQueuedStoredControllers(): void {
        let retained = 0;
        for (let index = this.head; index < this.queue.length; index++) {
            const queued = this.queue[index];
            if (queued && !(queued.type === 'cc' && queued.stored === true)) {
                this.queue[retained] = queued;
                retained++;
            }
        }
        this.queue.length = retained;
        this.head = 0;
    }

    discardQueuedController(cc: number): void {
        let retained = 0;
        for (let index = this.head; index < this.queue.length; index++) {
            const queued = this.queue[index];
            if (queued && !(queued.type === 'cc' && queued.cc === cc)) {
                this.queue[retained] = queued;
                retained++;
            }
        }
        this.queue.length = retained;
        this.head = 0;
    }

    /** Replace the queue with an empty array, as disposal always did. */
    clear(): void {
        this.queue = [];
        this.head = 0;
    }

    drain(limitFrame: number, inclusive = false): void {
        while (this.head < this.queue.length) {
            const queued = this.queue[this.head];
            if (!queued || queued.sampleFrame > limitFrame || (!inclusive && queued.sampleFrame === limitFrame)) {
                break;
            }
            this.dispatch(queued);
            this.head++;
        }
        if (this.head >= this.queue.length) {
            this.queue.length = 0;
            this.head = 0;
        }
    }

    renderSpans(renderOutput: LevainRenderOutput, output: LevainOutput, blockStart: number, frames: number): void {
        renderOutput.beginQuantum(frames);
        let cursor = 0;
        while (this.head < this.queue.length) {
            const queued = this.queue[this.head];
            if (!queued) {
                break;
            }
            const offset = Math.ceil(queued.sampleFrame - blockStart);
            if (offset >= frames) {
                break;
            }
            if (offset > cursor) {
                renderOutput.writeSpan(output, frames, cursor, offset);
                cursor = offset;
            }
            this.dispatch(queued);
            this.head++;
        }
        renderOutput.writeSpan(output, frames, cursor, frames);
    }
}
