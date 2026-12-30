/**
 * Grand Boule engine core shared by two host designs.
 *
 *  - **Live** the WASM engine runs in a Worker and publishes rendered blocks into a
 *    SharedArrayBuffer ring that a consumer worklet drains. A Grand Boule
 *    overload starves its own ring and only Grand Boule drops out; the rest of
 *    the session keeps its deadline.
 *  - **Offline** the engine runs inside an `AudioWorkletProcessor`.
 *    An `OfflineAudioContext` has no system-level audio callback and therefore no
 *    load value and no underrun (Web Audio §2.6), so the ring protects against a
 *    deadline that does not exist — while its back-pressure and its
 *    consumer-offset plane can collapse an export into silence.
 *
 * Every serious plugin API formalises the same split: VST3
 * `ProcessSetup::processMode`, CLAP `clap_plugin_render`. What must *not* differ
 * is the engine and its control surface, and this module is where that is
 * enforced. Both hosts import it; neither may re-implement it.
 *
 * ## Isolation
 *
 * It and its sibling worklet modules may import the generated wasm-bindgen glue
 * and one another, and nothing else. One of its two hosts is an
 * `AudioWorkletGlobalScope`, which has no DOM, no `fetch` and no app module
 * graph; the other is a Worker under the same rule. An import added here that
 * reaches into app, helper or module code breaks both.
 *
 * The worker layer may import the worklet layer, but a Worker cannot import
 * services and a worklet cannot import worker code; the shared core therefore
 * lives in the worklet layer so one implementation can serve both hosts without
 * crossing that boundary.
 *
 * ## What compile-time enforcement buys
 *
 * `dispatch` switches exhaustively over `GrandBouleDispatchMsg` and ends in a
 * `never` arm, so adding a message type without handling it fails the typecheck
 * instead of silently doing nothing in one host. Message drift is the failure
 * the compiler can catch. Render-loop drift — the two ~30-line loops that differ
 * in trigger, output target and clock — is the accepted residual.
 */

import { initSync, GrandBouleInstance } from '../wasm/daw_dsp.js';

import type { CreateGrandBouleInstanceInput, CreateGrandBouleInstanceOutput } from './grandBouleMessageTypes';

export type {
    GrandBoulePreviewNoteOnMsg,
    GrandBoulePreviewNoteOffMsg,
    GrandBouleNoteOnMsg,
    GrandBouleNoteOffMsg,
    GrandBouleNoteExpressionMsg,
    GrandBouleParamMsg,
    GrandBouleSustainMsg,
    GrandBouleUnaCordaMsg,
    GrandBouleSostenutoMsg,
    GrandBoulePedalMsg,
    GrandBouleFramedMsg,
    GrandBouleQueuedMsg,
    GrandBouleDispatchMsg,
    CreateGrandBouleInstanceInput,
    CreateGrandBouleInstanceOutput,
} from './grandBouleMessageTypes';
export type {
    GrandBouleFrameQueue,
    GrandBouleBlockFrames,
    ReceiveGrandBouleMessageInput,
} from './grandBouleFrameQueue';

export { dispatch, isFramedGrandBouleMsg, PARAM_MAP } from './grandBouleMessageDispatch';
export { createGrandBouleFrameQueue, isPlaceableGrandBouleMsg, receiveGrandBouleMessage } from './grandBouleFrameQueue';

/** Voice ceiling both hosts construct the engine with. */
export const GRAND_BOULE_VOICE_COUNT = 64;

/**
 * Instantiate the WASM engine. Both hosts use the same voice ceiling and path.
 */
export function createGrandBouleInstance({
    wasmModule,
    sampleRate,
}: CreateGrandBouleInstanceInput): CreateGrandBouleInstanceOutput {
    const exports = initSync({ module: wasmModule });
    return {
        instance: new GrandBouleInstance(sampleRate, GRAND_BOULE_VOICE_COUNT),
        memory: exports.memory,
    };
}

export type GrandBouleBlockViews = {
    /** The engine's left output for the block `update` was last called for. */
    readonly left: Float32Array;
    /** The engine's right output for the block `update` was last called for. */
    readonly right: Float32Array;
    /**
     * Point `left` and `right` at the block the engine just rendered, reusing
     * the cached views whenever the backing buffer, the pointers and the length
     * are unchanged. Pass `memory.buffer` read fresh after `process()`.
     *
     * Returns nothing on purpose: handing back a tuple would allocate an array
     * per block on the hit path and give back exactly what the cache saved.
     */
    update: (buffer: ArrayBufferLike, leftPtr: number, rightPtr: number, frames: number) => void;
};

/**
 * A pair of cached WASM linear-memory views over one rendered block.
 *
 * `new Float32Array(memory.buffer, ptr, length)` allocates even though it copies
 * nothing, so minting a pair per quantum feeds the GC on the render thread. The
 * views are rebuilt only when they must be: first block, a changed pointer or
 * block size, or — the correctness case — a `memory.grow()` that *detached* the
 * previous `ArrayBuffer` and left the cached view zero-length. Growth shows up
 * as a new buffer identity, which is why the caller must read `memory.buffer`
 * fresh each block and pass it in.
 *
 * This is the same contract as the other processors' `WasmView`, restated as the
 * engine core's own pair cache; the two caches share the blind spot below.
 *
 * **Shared blind spot, inherited deliberately.** Buffer *identity* is the growth
 * signal, and that only holds for a non-shared `WebAssembly.Memory`, where
 * `grow()` detaches the old `ArrayBuffer` and installs a new one. A memory
 * declared `shared` grows in place: `memory.buffer` keeps the same identity and
 * the same `byteLength`, so neither this cache nor the other processors'
 * `WasmView` would notice. It is safe today because the engine is built without
 * threads and its memory is not shared; a threaded build would have to compare
 * `byteLength` in both.
 *
 * Positional arguments and no return value, deliberately: an options object or a
 * returned tuple would allocate once per block and give back what the cache
 * saved. Read `left` / `right` after `update`.
 */
export function createGrandBouleBlockViews(): GrandBouleBlockViews {
    let cachedBuffer: ArrayBufferLike | null = null;
    let cachedLeftPtr = -1;
    let cachedRightPtr = -1;
    let cachedFrames = -1;

    // Annotated rather than inferred: `new Float32Array(0)` infers a view over a
    // plain `ArrayBuffer`, while a view minted over `WebAssembly.Memory`'s buffer
    // is `Float32Array<ArrayBufferLike>` — the wider type has to be the field's.
    const views: { left: Float32Array; right: Float32Array; update: GrandBouleBlockViews['update'] } = {
        left: new Float32Array(0),
        right: new Float32Array(0),
        update(buffer: ArrayBufferLike, leftPtr: number, rightPtr: number, frames: number): void {
            if (
                buffer === cachedBuffer &&
                leftPtr === cachedLeftPtr &&
                rightPtr === cachedRightPtr &&
                frames === cachedFrames
            ) {
                return;
            }
            views.left = new Float32Array(buffer, leftPtr, frames);
            views.right = new Float32Array(buffer, rightPtr, frames);
            cachedBuffer = buffer;
            cachedLeftPtr = leftPtr;
            cachedRightPtr = rightPtr;
            cachedFrames = frames;
        },
    };

    return views;
}
