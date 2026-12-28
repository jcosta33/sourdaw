/**
 * The native offline renderer, behind {@link AudioGraphBackend}.
 *
 * The rendering body is `daw-engine`'s timeline graph, reached through
 * `render_graph_offline` — the same scheduler the live CPAL callback drives,
 * with the calling thread standing in for the device (`crates/daw-engine/src/
 * offline.rs`). This file owns the TypeScript half: serialize contract batches
 * onto the wire mirror in `crates/sourdaw-native/src/commands/graph.rs`,
 * register clip material into the native sample pool, and drive the render.
 *
 * ── Why `apply` maps, and renders nothing ─────────────────────────────────
 *
 * The contract requires a batch to be refused **at apply time**, whole, before
 * any of it is applied — and nearly every refusal reason this backend is
 * accountable for (`smoothed-write-unsupported`, a routing cycle, the
 * queue-capacity refusals) is the native mapper's own. The exception is
 * {@link UNSUPPORTED_COMMAND_REASONS}, refused here because the native mapper
 * is shared with the live path and cannot refuse a command that path needs. So
 * `apply` probes through `map_graph_batch`: the incoming batch maps against
 * the graph the committed commands built, and the answer is the native
 * apply-result itself — refusal reasons and strip reports — with nothing
 * rendered. A probe that refuses commits nothing, so a rejected batch changes
 * nothing this backend will ever render — the same whole-or-nothing law
 * `apply_graph_commands` keeps on the live path. One honest caveat: clip
 * material is sent to the native sample pool *before* the probe, because a
 * `schedule-clip` the probe maps must find its sample there. The pool is
 * owner-scoped and immutable by material version. A refused batch releases
 * only its pending lease; accepted history keeps its previous claim.
 *
 * ── Where the committed history lives ─────────────────────────────────────
 *
 * On the native side, normally. Every probe names this backend's *mapping
 * session* (`sessionId`, plus the committed command count as `revision`) and
 * carries an empty `prior`, and the native side maps the batch against the
 * registry it is already holding under that key. A bounce of N batches
 * therefore crosses O(N) commands in total rather than the O(N²) a stateless
 * prior replay costs.
 *
 * The session is a cache, never the truth: `wireCommands` stays this backend's
 * committed history, both because the render sends it and because it is what
 * re-establishes a lost session. A native side that evicted or restarted
 * answers a session fault, and *that* leg — and only that leg — replays the
 * full prior, once, under the same key. Full-prior replay is the recovery
 * path, not the normal one.
 *
 * An offline backend deliberately never calls `apply_graph_commands`: that
 * command lazily starts the live CPAL engine (#1984), and a bounce must not
 * open an audio device. Its live sibling is `createNativeLiveGraphBackend`.
 *
 * ── The strip reports ─────────────────────────────────────────────────────
 *
 * Reports are the native mapping's own observations, carried across the wire:
 * the same touched-strip reports `graph.rs` builds from its post-batch
 * registry on the live path, scoped to the incoming batch by the split
 * `map_graph_batch` draws between the graph it already held and the commands
 * this call adds. Nothing is restated TS-side — a device the native side
 * degraded is absent because the native side observed it absent. The
 * `runtimeRevision` in the result stays this backend's own counter: a mapping
 * has no runtime, so the wire result deliberately carries none.
 */

import { logger } from '#/infra/logger/appLogger';

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommand,
    type AudioGraphCommandBatch,
    type AudioGraphStripReport,
} from '../../models/AudioGraphBackend';

import { type PlanarStereo } from './deinterleaveStereoPcm';
import { deinterleaveStereoPcmInto } from './deinterleaveStereoPcmInto';
import { isNativeOfflineRenderCancelled } from './isNativeOfflineRenderCancelled';
import { isNativeOfflineRenderHeadPastCeiling } from './isNativeOfflineRenderHeadPastCeiling';
import { type NativeGraphTransport } from './nativeGraphTransport';
import { NATIVE_OFFLINE_SECTION_FRAMES } from './nativeOfflineRenderFrames';
import { nativeTimelineMaterialLeases } from './nativeTimelineMaterialLeases';
import { readNativeStripReports } from './readNativeStripReports';
import { registerNativeSampleBanks, type AcquireNativeSampleBank } from './registerNativeSampleBanks';
import { releaseNativeSampleBankClaims } from './releaseNativeSampleBankClaims';
import { type NativeGraphWireCommand } from './serializeAudioGraphCommand';
import { serializeAudioGraphCommandBatch } from './serializeAudioGraphCommandBatch';

export const NATIVE_OFFLINE_BACKEND_ID = 'native/offline';

/**
 * The wire's fault marker for a `prior` that no longer replays.
 *
 * `map_graph_batch` answers refusals and seam faults down one error channel,
 * and this prefix is the only thing that tells them apart: it opens the
 * transport error the native side raises when the *already accepted* commands
 * fail to replay (`PRIOR_FAULT_PREFIX` in `crates/sourdaw-native/src/commands/
 * graph.rs`, where the same contract is recorded). It is a seam contract, not
 * a message — never reword one side alone.
 */
const PRIOR_FAULT_PREFIX = 'previously applied commands no longer map';

/**
 * The wire's fault marker for a mapping session the native side no longer
 * holds (`SESSION_FAULT_PREFIX` in `crates/sourdaw-native/src/commands/
 * graph.rs`). Unlike a prior fault it is *recoverable by design*: the backend
 * answers it by resending its full committed history once, which re-establishes
 * the session, so an evicted or restarted native side costs one stateless
 * apply instead of an export. A seam contract — never reword one side alone.
 */
const SESSION_FAULT_PREFIX = 'mapping session unknown';

export type NativeOfflineGraphBackendDeps = Readonly<{
    /** The render's rate; every batch time is mapped to frames against it. */
    sampleRate: number;
    /**
     * The command carrier: `createDesktopNativeGraphTransport()` in
     * production, the built addon in-process in the null test. Everything
     * law-bearing happens on this side of it.
     */
    transport: NativeGraphTransport;
    /**
     * Leases the decoded bank one device's `sampleBankKey` names, so the batch
     * can stage it before the probe is asked to map that device. Absent in a
     * caller whose producer emits no bank-carrying device, which then stages
     * nothing.
     */
    acquireNativeSampleBank?: AcquireNativeSampleBank;
    /**
     * The one-shot reply cutoff. Production omits it and uses one section
     * (`NATIVE_OFFLINE_SECTION_FRAMES`): a programme at or below one section
     * uses the one-shot command only when it prints no compensation head; every
     * longer programme and every head-printing programme streams. A test sets
     * it to exercise either path without a full-section payload.
     */
    oneShotFrameLimit?: number;
}>;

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

export type NativeOfflineGraphBackend = AudioGraphBackend &
    Readonly<{
        /**
         * Render everything applied so far. The implementation's own surface,
         * beside the contract, exactly as the web backend's node accessors
         * are: the contract routes commands, and what a caller then does with
         * the built graph is the implementation's vocabulary.
         */
        render: (frames: number, options?: NativeOfflineRenderOptions) => Promise<PlanarStereo>;
        /**
         * Render straight into a destination's channel views. The shipped
         * cutoff lets one-shot hold at most a one-section reply and scratch
         * pair, only for a no-printed-head render; every longer programme and
         * every head-printing programme streams one bounded section per pull
         * (see [`NativeOfflineRenderTarget`]). `frames` is the whole native
         * render span; `target.frameCount` frames are written starting at
         * `options.cropStartFrame`.
         */
        renderInto: (
            target: NativeOfflineRenderTarget,
            frames: number,
            options?: NativeOfflineRenderOptions
        ) => Promise<void>;
    }>;

/**
 * The commands this backend refuses on its own, ahead of the native probe.
 *
 * The header's rule is that validation lives on the native side, and this is
 * the one class it cannot hold: `map_command` is shared with the live path, and
 * these commands are exactly what that path is meant to carry — the monitor
 * gate, and the master fader a rolling engine smooths towards. A native mapper
 * that refused them would break the live session; one that accepts them leaves
 * a bounce accepting-and-ignoring a command it has no monitor and no live fader
 * to apply, and whose own contract in `AudioGraphBackend` says an offline
 * backend must refuse it. So the refusal is sited where that is true — here —
 * and it mirrors `createWebAudioOfflineBackend`, because both offline backends
 * owe the caller the same answer.
 */
const UNSUPPORTED_COMMAND_REASONS: Partial<Record<AudioGraphCommand['kind'], string>> = {
    'set-track-input-monitoring': 'an offline render cannot open live input',
    'release-track-input-carrier': 'an offline render does not carry live input',
    'start-grand-boule-preview': 'a Grand Boule preview requires a live native graph',
    'release-grand-boule-preview': 'a Grand Boule preview requires a live native graph',
    'set-monitor-shadow': 'an offline render has no monitor to shadow: its output is the file, not a speaker',
    'set-master-gain': 'an offline render applies the master level itself, from the project',
    'set-transport-maps': 'an offline render has a fixed tempo map and no live loop region',
};

function describeUnsupported(command: AudioGraphCommand): string | null {
    return UNSUPPORTED_COMMAND_REASONS[command.kind] ?? null;
}

function rejected(reason: string): AudioGraphApplyResult {
    return { acceptance: 'rejected', application: 'not-applied', reason };
}

function reasonOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

type MappedOutcome =
    | Readonly<{ outcome: 'rejected'; reason: string }>
    | Readonly<{ outcome: 'mapped'; reports: readonly AudioGraphStripReport[] }>;

/**
 * Read the mapping wire's apply-result mirror. It speaks exactly two
 * outcomes — `rejected` and accepted+`applied` — so any other shape is a
 * seam defect and throws rather than passing as a result.
 */
function readMappedResult(value: unknown): MappedOutcome {
    const payload = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
    if (payload?.acceptance === 'rejected') {
        const reason = payload.reason;
        return {
            outcome: 'rejected',
            reason: typeof reason === 'string' ? reason : 'refused without a reason',
        };
    }
    if (payload?.acceptance === 'accepted' && payload.application === 'applied') {
        return { outcome: 'mapped', reports: readNativeStripReports(payload.reports, 'map_graph_batch') };
    }
    throw new Error(`map_graph_batch answered an unknown outcome: ${JSON.stringify(value)}`);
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

export function createNativeOfflineGraphBackend(deps: NativeOfflineGraphBackendDeps): NativeOfflineGraphBackend {
    const { sampleRate, transport, acquireNativeSampleBank } = deps;
    const oneShotFrameLimit = deps.oneShotFrameLimit ?? NATIVE_OFFLINE_SECTION_FRAMES;

    /** Every command accepted so far, in application order, wire-shaped. */
    let wireCommands: NativeGraphWireCommand[] = [];
    /**
     * This backend's mapping-session name on the native side. Fresh per
     * backend so two renders can never resume each other's history.
     */
    let sessionId = `offline-${crypto.randomUUID()}`;
    /**
     * This instance's own name in {@link claimedNativeSampleBankKeysByBackend},
     * suffixed with `sessionId` rather than reused as the public `backendId`:
     * two bounces may overlap, and the public id names the implementation for
     * diagnostics and parity reports, not one running instance of it. Claims
     * only — nothing that reads `backendId` off this backend compares it to
     * this value.
     */
    const claimBackendId = `${NATIVE_OFFLINE_BACKEND_ID}:${sessionId}`;
    const material = nativeTimelineMaterialLeases.createConsumer(transport);
    let runtimeRevision = 0;
    let disposed = false;

    /**
     * Fill the export destination straight from the native reply stream.
     *
     * A programme at or below the one-shot cutoff (shipped: one section) that
     * prints no compensation head keeps the one-shot reply: EngineFrameZero
     * gives it head 0, and its returned reply and the backend's planar scratch
     * pair fit one section. A programme past the cutoff — and every
     * `printsCompensationHead` render — begins a sectioned session and pulls
     * one bounded section at a time, consuming the head in bounded pieces. On
     * that path the section is deinterleaved into a scratch pair that grows no
     * larger than the largest reply (one section), then copied into the
     * destination channels at its offset; frames before the crop and after the
     * output range are discarded in the same bounded pass. The destination's
     * `AudioBuffer` scales with the output; bounded export working memory
     * beyond it remains #4634.
     */
    function renderInto(
        target: NativeOfflineRenderTarget,
        frames: number,
        options: NativeOfflineRenderOptions = {}
    ): Promise<void> {
        if (disposed) {
            throw new Error('native offline backend disposed');
        }
        validateRenderFrames(target, frames);
        const cropStartFrame = validateRenderCrop(target, frames, options);

        async function renderWithinLease(): Promise<void> {
            const run: NativeOfflineRenderRun = {
                transport,
                sampleRate,
                oneShotFrameLimit,
                wireCommands,
                target,
                frames,
                cropStartFrame,
                options,
                context: material.context(),
                attempt: beginRenderAttempt(transport, options),
            };
            try {
                await renderNativeProgramme(run);
                if (run.attempt.deliveredFrames !== frames) {
                    throw new Error(
                        `the native offline render delivered ${String(run.attempt.deliveredFrames)} of ` +
                            `${String(frames)} frames`
                    );
                }
                material.assertOpen();
            } catch (error) {
                // A failure between pulls leaves its worker idle with the
                // admission slot held until the cancel wakes it; a finished
                // one-shot has no section to release.
                await releaseSections(run, error);
                throw error;
            } finally {
                run.attempt.stopRender.release();
            }
        }

        return material.run(renderWithinLease);
    }

    return {
        backendId: NATIVE_OFFLINE_BACKEND_ID,

        async apply(batch: AudioGraphCommandBatch): Promise<AudioGraphApplyResult> {
            if (disposed) {
                return rejected('backend disposed');
            }
            if (batch.schemaVersion !== 1) {
                return rejected(`unsupported command schema version ${String(batch.schemaVersion)}`);
            }
            // Refuse the whole batch before anything of it crosses the wire —
            // ahead of the sample registrations, which the header records as
            // the one step the probe cannot roll back.
            for (const command of batch.commands) {
                const reason = describeUnsupported(command);
                if (reason) {
                    return rejected(`${NATIVE_OFFLINE_BACKEND_ID} cannot apply "${command.kind}": ${reason}`);
                }
            }

            let captured: ReturnType<typeof material.capture>;
            try {
                captured = material.capture(batch.commands);
            } catch (error) {
                return rejected(reasonOf(error));
            }
            return material
                .run(async (): Promise<AudioGraphApplyResult> => {
                    let claim;
                    try {
                        // The lease pins the union of accepted history and incoming
                        // material, including older versions of a reused source id.
                        claim = await material.prepare(batch.commands, batch.replaceTopology, captured);
                    } catch (error) {
                        return rejected(reasonOf(error));
                    }
                    let retained = false;
                    try {
                        const incoming = serializeAudioGraphCommandBatch(batch, claim);

                        if (acquireNativeSampleBank) {
                            // Bank material after the clip material and still before the
                            // probe: a device built from a staged bank is refused by
                            // `map_device` until the bank is committed, and that refusal
                            // takes the whole batch. Staging never refuses the batch of its
                            // own accord — an instrument that could not be staged is one
                            // device the probe then names, not a bounce that never started.
                            await registerNativeSampleBanks({
                                transport,
                                commands: batch.commands,
                                acquire: acquireNativeSampleBank,
                                replaceTopology: batch.replaceTopology,
                                backendId: claimBackendId,
                            });
                        }

                        // The whole-batch probe (see the header): the incoming batch maps
                        // against the graph the native side already holds under this
                        // backend's session key, nothing renders. A refusal is the native
                        // side's own reasons and commits nothing; an acceptance carries
                        // the native reports. `prior` stays empty here — the recovery leg
                        // below is the only place the committed history re-crosses.
                        material.assertOpen();
                        const nextSessionId = batch.replaceTopology ? `offline-${crypto.randomUUID()}` : sessionId;
                        const session = {
                            sessionId: nextSessionId,
                            revision: batch.replaceTopology ? 0 : wireCommands.length,
                        };
                        let mappedRaw: unknown;
                        try {
                            mappedRaw = await transport.mapGraphBatch({
                                prior: [],
                                batch: incoming,
                                sampleRate,
                                session,
                            });
                        } catch (error) {
                            const reason = reasonOf(error);
                            if (!reason.startsWith(SESSION_FAULT_PREFIX)) {
                                // A prior fault is not this batch's refusal: those commands
                                // were accepted once, so a mapping that no longer takes
                                // them is a broken seam invariant, and shaping it as
                                // `rejected` would blame the incoming batch for a fault it
                                // did not cause and hand the caller a reason no command of
                                // theirs explains. It surfaces as a throw, exactly as a
                                // malformed wire result does (`readMappedResult`) — one
                                // law for seam defects. (Unreachable from the empty-prior
                                // probe, which replays nothing; kept for the law's sake.)
                                if (reason.startsWith(PRIOR_FAULT_PREFIX)) {
                                    throw error;
                                }
                                return rejected(reason);
                            }
                            // Recovery, exactly once: the full committed history replays
                            // as the prior and re-establishes the session under the same
                            // key. A session fault here *again* would mean the native side
                            // cannot hold what it just built; it is not retried a second
                            // time — it falls into the same `rejected` answer as any other
                            // non-prior transport error, so the caller declines and falls
                            // back to the Web Audio render instead of looping.
                            try {
                                mappedRaw = await transport.mapGraphBatch({
                                    prior: batch.replaceTopology ? [] : wireCommands,
                                    batch: incoming,
                                    sampleRate,
                                    session,
                                });
                            } catch (retryError) {
                                const retryReason = reasonOf(retryError);
                                if (retryReason.startsWith(PRIOR_FAULT_PREFIX)) {
                                    throw retryError;
                                }
                                return rejected(retryReason);
                            }
                        }
                        material.assertOpen();
                        const mapped = readMappedResult(mappedRaw);
                        if (mapped.outcome === 'rejected') {
                            return rejected(mapped.reason);
                        }

                        await material.accept(claim);
                        if (batch.replaceTopology) {
                            wireCommands = [...incoming.commands];
                        } else {
                            wireCommands = [...wireCommands, ...incoming.commands];
                        }
                        sessionId = nextSessionId;
                        retained = true;
                        runtimeRevision += 1;
                        return {
                            acceptance: 'accepted',
                            application: 'applied',
                            ...(batch.correlation ? { correlation: batch.correlation } : {}),
                            runtimeRevision,
                            reports: mapped.reports,
                        };
                    } finally {
                        if (!retained) {
                            await material.decline(claim);
                        }
                    }
                })
                .catch((error: unknown) => {
                    if (material.isClosed()) {
                        return rejected(reasonOf(error));
                    }
                    throw error;
                });
        },

        async render(frames: number, options: NativeOfflineRenderOptions = {}): Promise<PlanarStereo> {
            // Deliberately not caught: after every batch was accepted whole, a
            // refusal here describes the render request or the runtime, not a
            // command, and folding it into silence would hand back a file that
            // is not the project.
            //
            // The render envelope carries no correlation: correlation is a
            // per-batch staleness key, echoed at apply time on each batch's own
            // probe, and this render applies no batch. `schemaVersion` is the
            // wire schema this file speaks — `apply` refused anything else.
            const left = new Float32Array(frames);
            const right = new Float32Array(frames);
            await renderInto({ frameCount: frames, left, right }, frames, options);
            return { left, right };
        },

        renderInto,

        dispose(): void {
            if (disposed) {
                return;
            }
            disposed = true;
            material.dispose();
            wireCommands = [];
            // This bounce's own sample-bank claim names nothing once it can
            // send no further batch, so a later replacement elsewhere is free
            // to reclaim a bank this bounce used to name.
            releaseNativeSampleBankClaims(claimBackendId);
        },
    };
}
