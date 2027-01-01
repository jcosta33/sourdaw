import { logger } from '#/infra/logger/appLogger';

import { deinterleaveStereoPcmInto } from './deinterleaveStereoPcmInto';
import { isNativeOfflineRenderCancelled } from './isNativeOfflineRenderCancelled';
import { isNativeOfflineRenderHeadPastCeiling } from './isNativeOfflineRenderHeadPastCeiling';
import { type NativeGraphTransport } from './nativeGraphTransport';
import { NATIVE_OFFLINE_SECTION_FRAMES } from './nativeOfflineRenderFrames';
import { type NativeGraphWireCommand } from './serializeAudioGraphCommand';

export type NativeOfflineRenderOptions = Readonly<{
    /**
     * Stops the render while it is in flight: the backend names the render it
     * starts, and an abort cancels exactly that one on the native side, which
     * then rejects it as cancelled. A signal already aborted when `render()` is
     * called sends the cancel at once, and the native side keeps it for the
     * render under that id that follows, so that render is cancelled before it
     * builds anything. Nothing is sent for an abort after the render settles.
     */
    abortSignal?: AbortSignal;
    /**
     * Have the engine render its master compensation depth ahead of `frames`
     * and drop it, so the returned PCM starts on the master's timeline frame
     * zero (`RenderGraphOfflineInput.printsCompensationHead`).
     */
    printsCompensationHead?: boolean;
    /**
     * Native output frames to discard before writing to the destination. A
     * selection print allocates only its output range and drops the timeline
     * history and programme head as the sections stream past them.
     */
    cropStartFrame?: number;
}>;

/**
 * The buffer a streaming render fills directly: the export's destination
 * channel views and how many frames of the native render they receive. The
 * `AudioBuffer` behind them scales with the output and is the export's own
 * allocation. The shipped one-shot path takes only a no-printed-head render
 * whose reply and backend scratch pair fit one section; the sectioned path
 * holds one section per pull. Bounded export working memory beyond the
 * destination remains #4634 and is not fixed here.
 */
export type NativeOfflineRenderTarget = Readonly<{
    frameCount: number;
    left: Float32Array;
    right: Float32Array;
}>;

type NativeOfflineRenderMaterial = Readonly<{
    assertOpen(): void;
    context(): Readonly<{ lease: string }>;
    run<Result>(operation: () => Promise<Result>): Promise<Result>;
}>;

type NativeOfflineRenderProgrammeInput = Readonly<{
    transport: NativeGraphTransport;
    sampleRate: number;
    oneShotFrameLimit: number;
    wireCommands: () => readonly NativeGraphWireCommand[];
    material: NativeOfflineRenderMaterial;
    target: NativeOfflineRenderTarget;
    frames: number;
    options: NativeOfflineRenderOptions;
}>;

type NativeOfflineRenderAttempt = {
    renderId: string;
    stopRender: { release: () => void };
    scratchLeft: Float32Array;
    scratchRight: Float32Array;
    deliveredFrames: number;
    sectionedSession: boolean;
    printsCompensationHead: boolean;
};

type NativeOfflineRenderRun = Readonly<{
    transport: NativeGraphTransport;
    sampleRate: number;
    oneShotFrameLimit: number;
    wireCommands: readonly NativeGraphWireCommand[];
    target: NativeOfflineRenderTarget;
    frames: number;
    cropStartFrame: number;
    options: NativeOfflineRenderOptions;
    context: Readonly<{ lease: string }>;
    attempt: NativeOfflineRenderAttempt;
}>;

function reasonOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Asks the native side to stop `renderId`; a cancel that cannot reach it is logged, never thrown. */
function cancelListener(cancel: (renderId: string) => Promise<void>, renderId: string): () => void {
    return () => {
        void cancel(renderId).catch((error: unknown) => {
            logger.warn(`cancel_graph_offline did not reach render ${renderId}: ${reasonOf(error)}`);
        });
    };
}

/**
 * Cancel `renderId` on the native side when `abortSignal` fires, until
 * released. A cancel that fails is logged and nothing more: the render it did
 * not reach finishes or fails on its own, and the caller's checkpoint after it
 * still ends a cancelled export.
 */
function cancelOnAbort(input: {
    transport: NativeGraphTransport;
    renderId: string;
    abortSignal: AbortSignal | undefined;
}): { release: () => void } {
    const { transport, renderId, abortSignal } = input;
    const cancel = transport.cancelGraphOfflineRender;
    if (abortSignal === undefined || cancel === undefined) {
        return { release: () => {} };
    }
    const onAbort = cancelListener(cancel, renderId);
    if (abortSignal.aborted) {
        onAbort();
        return { release: () => {} };
    }
    abortSignal.addEventListener('abort', onAbort, { once: true });
    return { release: () => abortSignal.removeEventListener('abort', onAbort) };
}

function validateRenderFrames(target: NativeOfflineRenderTarget, frames: number): void {
    if (!Number.isInteger(frames) || frames <= 0) {
        throw new Error(`a native offline render needs whole positive frames; got ${String(frames)}`);
    }
    if (!Number.isInteger(target.frameCount) || target.frameCount < 0) {
        throw new Error(`the render destination needs whole frames; got ${String(target.frameCount)}`);
    }
    if (target.left.length < target.frameCount || target.right.length < target.frameCount) {
        throw new Error(
            `the render destination is shorter than its ${String(target.frameCount)} frames: ` +
                `${String(target.left.length)} left, ${String(target.right.length)} right`
        );
    }
}

function validateRenderCrop(
    target: NativeOfflineRenderTarget,
    frames: number,
    options: NativeOfflineRenderOptions
): number {
    const cropStartFrame = options.cropStartFrame ?? 0;
    if (!Number.isInteger(cropStartFrame) || cropStartFrame < 0) {
        throw new Error(`the render crop start must be whole non-negative frames; got ${String(cropStartFrame)}`);
    }
    if (cropStartFrame + target.frameCount > frames) {
        throw new Error(
            `the render destination asks for frames ${String(cropStartFrame)}..` +
                `${String(cropStartFrame + target.frameCount)} of a ${String(frames)}-frame render`
        );
    }
    return cropStartFrame;
}

function beginRenderAttempt(
    transport: NativeGraphTransport,
    options: NativeOfflineRenderOptions
): NativeOfflineRenderAttempt {
    const renderId = crypto.randomUUID();
    return {
        renderId,
        stopRender: cancelOnAbort({ transport, renderId, abortSignal: options.abortSignal }),
        scratchLeft: new Float32Array(0),
        scratchRight: new Float32Array(0),
        deliveredFrames: 0,
        sectionedSession: false,
        printsCompensationHead: options.printsCompensationHead ?? false,
    };
}

function writeRenderReply(run: NativeOfflineRenderRun, bytes: Uint8Array, replyFrames: number): void {
    const { attempt, target, cropStartFrame } = run;
    if (attempt.scratchLeft.length < replyFrames) {
        attempt.scratchLeft = new Float32Array(replyFrames);
        attempt.scratchRight = new Float32Array(replyFrames);
    }
    deinterleaveStereoPcmInto({
        bytes,
        frames: replyFrames,
        left: attempt.scratchLeft,
        right: attempt.scratchRight,
    });
    const replyStart = attempt.deliveredFrames;
    const replyEnd = replyStart + replyFrames;
    const windowStart = cropStartFrame;
    const windowEnd = cropStartFrame + target.frameCount;
    const copyStart = Math.max(replyStart, windowStart);
    const copyEnd = Math.min(replyEnd, windowEnd);
    if (copyEnd > copyStart) {
        const sourceStart = copyStart - replyStart;
        const sourceEnd = copyEnd - replyStart;
        const destinationStart = copyStart - windowStart;
        target.left.set(attempt.scratchLeft.subarray(sourceStart, sourceEnd), destinationStart);
        target.right.set(attempt.scratchRight.subarray(sourceStart, sourceEnd), destinationStart);
    }
    attempt.deliveredFrames = replyEnd;
}

async function streamRenderSections(run: NativeOfflineRenderRun): Promise<void> {
    const { transport, sampleRate, wireCommands, frames, context, attempt } = run;
    await transport.beginGraphOffline({
        batch: { schemaVersion: 1, timelineLease: context.lease, commands: wireCommands },
        frames,
        sampleRate,
        renderId: attempt.renderId,
        printsCompensationHead: attempt.printsCompensationHead,
    });
    attempt.sectionedSession = true;
    while (attempt.deliveredFrames < frames) {
        const bytes = await transport.nextGraphOfflineSection({ renderId: attempt.renderId });
        // A section wholly inside the printed compensation head carries no
        // output frames yet: the head is consumed from the front of the
        // programme in bounded pieces, so an empty reply is progress when the
        // head is deeper than one section. A worker that has ended answers the
        // next pull with a session-unknown refusal, not another empty reply.
        if (bytes.byteLength === 0) {
            continue;
        }
        if (bytes.byteLength % 8 !== 0) {
            throw new Error(
                `the sectioned native render answered ${String(bytes.byteLength)} bytes; ` +
                    'interleaved stereo f32 frames are 8 bytes each'
            );
        }
        const replyFrames = bytes.byteLength / 8;
        if (replyFrames > NATIVE_OFFLINE_SECTION_FRAMES) {
            throw new Error(
                `the sectioned native render answered ${String(replyFrames)} frames, ` +
                    `past its ${String(NATIVE_OFFLINE_SECTION_FRAMES)}-frame section`
            );
        }
        if (attempt.deliveredFrames + replyFrames > frames) {
            throw new Error(`the sectioned native render answered more than its ${String(frames)} frames`);
        }
        writeRenderReply(run, bytes, replyFrames);
    }
}

async function releaseSections(run: NativeOfflineRenderRun, error: unknown): Promise<void> {
    const cancel = run.transport.cancelGraphOfflineRender;
    if (cancel === undefined || !run.attempt.sectionedSession) {
        return;
    }
    if (run.options.abortSignal?.aborted === true || isNativeOfflineRenderCancelled(error)) {
        return;
    }
    try {
        await cancel(run.attempt.renderId);
    } catch (cancelError: unknown) {
        logger.warn(`cancel_graph_offline did not release render ${run.attempt.renderId}: ${reasonOf(cancelError)}`);
    }
}

async function retryWithSections(run: NativeOfflineRenderRun, error: unknown): Promise<void> {
    if (run.options.abortSignal?.aborted === true) {
        throw error;
    }
    // The short reply refused its compensation head alone; the same programme
    // streams through the sectioned session, whose head is consumed in bounded
    // pieces. The retry is a new native render under a new id: the old render
    // finished, and an abort must cancel the session that is actually running,
    // not the finished one-shot. An export already aborted does not begin the
    // retry at all.
    run.attempt.stopRender.release();
    run.attempt.renderId = crypto.randomUUID();
    run.attempt.stopRender = cancelOnAbort({
        transport: run.transport,
        renderId: run.attempt.renderId,
        abortSignal: run.options.abortSignal,
    });
    run.attempt.deliveredFrames = 0;
    run.attempt.scratchLeft = new Float32Array(0);
    run.attempt.scratchRight = new Float32Array(0);
    await streamRenderSections(run);
}

async function renderOneShot(run: NativeOfflineRenderRun): Promise<void> {
    try {
        const bytes = await run.transport.renderGraphOffline({
            batch: { schemaVersion: 1, timelineLease: run.context.lease, commands: run.wireCommands },
            frames: run.frames,
            sampleRate: run.sampleRate,
            renderId: run.attempt.renderId,
            printsCompensationHead: run.attempt.printsCompensationHead,
        });
        const expectedBytes = run.frames * 2 * 4;
        if (bytes.byteLength !== expectedBytes) {
            throw new Error(
                `render_graph_offline answered ${String(bytes.byteLength)} bytes for ` +
                    `${String(run.frames)} frames; expected ${String(expectedBytes)}`
            );
        }
        writeRenderReply(run, bytes, run.frames);
    } catch (error: unknown) {
        if (!isNativeOfflineRenderHeadPastCeiling(error)) {
            throw error;
        }
        await retryWithSections(run, error);
    }
}

async function renderNativeProgramme(run: NativeOfflineRenderRun): Promise<void> {
    if (run.frames > run.oneShotFrameLimit || run.attempt.printsCompensationHead) {
        await streamRenderSections(run);
        return;
    }
    await renderOneShot(run);
}

export async function renderNativeOfflineProgramme(input: NativeOfflineRenderProgrammeInput): Promise<void> {
    validateRenderFrames(input.target, input.frames);
    const cropStartFrame = validateRenderCrop(input.target, input.frames, input.options);

    await input.material.run(async () => {
        const run: NativeOfflineRenderRun = {
            transport: input.transport,
            sampleRate: input.sampleRate,
            oneShotFrameLimit: input.oneShotFrameLimit,
            wireCommands: input.wireCommands(),
            target: input.target,
            frames: input.frames,
            cropStartFrame,
            options: input.options,
            context: input.material.context(),
            attempt: beginRenderAttempt(input.transport, input.options),
        };
        try {
            await renderNativeProgramme(run);
            if (run.attempt.deliveredFrames !== run.frames) {
                throw new Error(
                    `the native offline render delivered ${String(run.attempt.deliveredFrames)} of ` +
                        `${String(run.frames)} frames`
                );
            }
            input.material.assertOpen();
        } catch (error) {
            await releaseSections(run, error);
            throw error;
        } finally {
            run.attempt.stopRender.release();
        }
    });
}
