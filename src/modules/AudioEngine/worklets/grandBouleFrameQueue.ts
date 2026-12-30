/**
 * Frame-ordered Grand Boule control queue: the placement rule, drain and
 * in-place queue operations both hosts share.
 */

import { dispatch, isFramedGrandBouleMsg, isNoteMsg, isPedalMsg } from './grandBouleMessageDispatch';

import type { GrandBouleInstance } from '../wasm/daw_dsp.js';
import type {
    GrandBouleDispatchMsg,
    GrandBouleFramedMsg,
    GrandBoulePedalMsg,
    GrandBouleQueuedMsg,
} from './grandBouleMessageTypes';

export type GrandBouleFrameQueue = {
    /** Place a framed message at its frame, keeping the queue ordered. */
    enqueue: (msg: GrandBouleQueuedMsg) => void;
    /**
     * Deliver everything due strictly before `blockEndFrame`, each note at its
     * own sample offset inside the block starting at `blockStartFrame`.
     *
     * Positional arguments rather than a block object: this runs once per
     * rendered block on both hosts, and an object literal per block would
     * allocate on the render path.
     */
    drain: (instance: GrandBouleInstance, blockStartFrame: number, blockEndFrame: number) => void;
    /** Drop every pending framed message. */
    clear: () => void;
    /** Drop pending notes/expression while preserving scheduled parameter and pedal state. */
    discardNotes: () => void;
    /** Drop every pending move of one pedal, leaving notes, parameters and the other pedals queued. */
    discardPedal: (kind: GrandBoulePedalMsg['type']) => void;
    /** Drop every pending pedal move stored playback posted, leaving the ones a performer played, notes and parameters. */
    discardStored: () => void;
    /**
     * Pull every pending pedal move back to `frame` when it sits later, keeping
     * their order. A host whose clock steps back (a flush that restarts the
     * block clock) calls this so the pedal state it kept stays ahead of any
     * pedal move stamped from the new clock afterwards. Parameters keep their
     * frames: their order against pedals decides nothing, and pulling a future
     * parameter forward would apply it early.
     */
    capPendingFrames: (frame: number) => void;
    /** Pending messages, for tests and for host-side assertions. */
    size: () => number;
};

/**
 * A frame-ordered queue of control messages awaiting the block that contains them.
 *
 * Bounded by the transport's scheduling look-ahead live, and by the part length
 * offline — an export posts every note before rendering starts, which is exactly
 * why the queue exists at all. The drain path allocates nothing: only `enqueue`,
 * which runs on message arrival, touches the array's capacity, and the backing
 * array is truncated only once the queue has fully drained.
 */
export function createGrandBouleFrameQueue(): GrandBouleFrameQueue {
    /** `head` is the read index, so draining never shifts the array. */
    const queue: GrandBouleQueuedMsg[] = [];
    let head = 0;

    /** Compact the pending messages in place down to those `keep` accepts, preserving order. */
    function retain(keep: (queued: GrandBouleQueuedMsg) => boolean): void {
        let retained = 0;
        for (let index = head; index < queue.length; index++) {
            const queued = queue[index];
            if (queued && keep(queued)) {
                queue[retained] = queued;
                retained++;
            }
        }
        queue.length = retained;
        head = 0;
    }

    return {
        enqueue(msg) {
            // Insert keeping the queue sorted by frame, and stable within a
            // frame so a `noteExpression` posted after its `noteOn` at the same
            // frame still lands behind it — the voice must exist before it is
            // bent.
            let lo = head;
            let hi = queue.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                const candidate = queue[mid];
                if (candidate && candidate.sampleFrame <= msg.sampleFrame) {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            queue.splice(lo, 0, msg);
        },

        drain(instance, blockStartFrame, blockEndFrame) {
            // `blockEndFrame` is exclusive: a frame sitting exactly on the
            // boundary belongs to the next block.
            while (head < queue.length) {
                const queued = queue[head];
                if (!queued || queued.sampleFrame >= blockEndFrame) {
                    break;
                }
                // A frame behind this block's start is a message that arrived
                // late; it sounds at the head of the block rather than being
                // held back another one.
                const offset = Math.max(0, queued.sampleFrame - blockStartFrame);
                if (!dispatch(instance, queued, offset)) {
                    // The engine's block list is full. Leave this message and
                    // everything behind it queued for the next block: late,
                    // never dropped, and still in the order the caller wrote.
                    break;
                }
                head++;
            }
            if (head >= queue.length) {
                queue.length = 0;
                head = 0;
            }
        },

        clear() {
            queue.length = 0;
            head = 0;
        },

        discardNotes() {
            retain((queued) => !isNoteMsg(queued));
        },

        discardPedal(kind) {
            retain((queued) => queued.type !== kind);
        },

        discardStored() {
            retain((queued) => !(isPedalMsg(queued) && queued.stored === true));
        },

        capPendingFrames(frame) {
            for (let index = head; index < queue.length; index++) {
                const queued = queue[index];
                if (queued && isPedalMsg(queued) && queued.sampleFrame > frame) {
                    queue[index] = { ...queued, sampleFrame: frame };
                }
            }
        },

        size() {
            return queue.length - head;
        },
    };
}

/** True when a framed message carries a frame a host can actually place. */
export function isPlaceableGrandBouleMsg(msg: GrandBouleFramedMsg): msg is GrandBouleQueuedMsg {
    return msg.sampleFrame !== undefined && Number.isFinite(msg.sampleFrame);
}

/**
 * The block the engine is about to produce, on the host clock a message's
 * `sampleFrame` is expressed in.
 *
 * The worker reads it off the ring write head plus the consumer offset, the
 * offline worklet off its worklet frame clock. `endFrame` is exclusive: a frame landing
 * exactly on it belongs to the next block.
 */
export type GrandBouleBlockFrames = {
    startFrame: number;
    endFrame: number;
};

export type ReceiveGrandBouleMessageInput = {
    instance: GrandBouleInstance;
    queue: GrandBouleFrameQueue;
    msg: GrandBouleDispatchMsg;
    /** `null` when the host cannot place a frame yet, which voices immediately. */
    block: GrandBouleBlockFrames | null;
};

function isFramelessPedalMove(msg: GrandBouleDispatchMsg): msg is GrandBoulePedalMsg {
    return isPedalMsg(msg) && !isPlaceableGrandBouleMsg(msg) && msg.stored !== true;
}

function shouldQueueFramedMsg(msg: GrandBouleFramedMsg, block: GrandBouleBlockFrames): boolean {
    if (msg.type !== 'param') {
        return true;
    }
    return isPlaceableGrandBouleMsg(msg) && msg.sampleFrame >= block.endFrame;
}

/**
 * Place a control message in the frame queue; the host's once-per-render drain
 * hands it to the engine.
 *
 * This is the one entry point both hosts route control messages through, so the
 * placement rule cannot differ between them. Parameter timing is not part of
 * that rule: a parameter with no usable frame, or one whose frame lies inside
 * the block about to render, applies on arrival, and only a parameter framed
 * beyond that block waits in the queue for the block that contains it. Every
 * other framed message is only enqueued — at its own frame, or at the block's first frame when it is behind
 * the block, has no frame, or has none a host can place — and never drained
 * here. Draining on arrival would push a queued note-off ahead of a later
 * arriving pedal that sorts before it. The drain runs once per render, so the
 * engine's list receives pushes in non-decreasing frame order, in arrival order
 * at equal frames. A drain stops at the first message the engine refuses,
 * leaving it and everything behind it for the next block: late, never dropped,
 * never reordered. With no clock to queue against (`block === null`) a message
 * voices immediately.
 *
 * A pedal move with no usable frame is the newest gesture, so it first removes
 * the queued moves of the same pedal; a queued one would otherwise drain after
 * it and put the pedal back. Notes, parameters and the other pedals stay queued.
 * A frameless move that stored playback posted is the exception: it speaks only
 * for stored playback, so it leaves a performer's queued moves alone and relies
 * on `discardStoredPedals`, sent before it, to clear the stored ones.
 */
export function receiveGrandBouleMessage({ instance, queue, msg, block }: ReceiveGrandBouleMessageInput): void {
    if (msg.type === 'allNotesOff') {
        // A panic must also drop what has not sounded yet, or the pending
        // look-ahead window keeps arriving after the user asked for silence.
        queue.discardNotes();
        dispatch(instance, msg);
        return;
    }
    if (msg.type === 'discardStoredPedals') {
        queue.discardStored();
        return;
    }

    if (isFramelessPedalMove(msg)) {
        queue.discardPedal(msg.type);
    }

    if (block === null || !isFramedGrandBouleMsg(msg)) {
        dispatch(instance, msg);
        return;
    }

    if (!shouldQueueFramedMsg(msg, block)) {
        dispatch(instance, msg);
        return;
    }

    const sampleFrame = isPlaceableGrandBouleMsg(msg) ? Math.max(msg.sampleFrame, block.startFrame) : block.startFrame;
    queue.enqueue({ ...msg, sampleFrame });
}
