/**
 * The live native engine, behind {@link AudioGraphBackend} (#3066, D3.c.4a).
 *
 * The offline sibling in this directory probes through `map_graph_batch` and
 * renders nothing; this one is the other half of the same seam: it applies a
 * batch to the **running** engine through `apply_graph_commands`. That command
 * is also the engine's bootstrap — `daw-engine` spawns its audio stream on the
 * first batch (#1984) — so the first `apply` a session makes is what starts the
 * native engine, and a machine where it cannot start answers `rejected` with an
 * `engine-not-running:` reason rather than throwing.
 *
 * ── Why so little happens here ────────────────────────────────────────────
 *
 * Everything law-bearing already lives on one side of this file or the other.
 * The commands are built by the producer
 * (`useCases/livePlayback/projectLiveGraphTopology.ts`); the wire mirror is
 * `serializeAudioGraphCommandBatch`; the validation, the whole-or-nothing
 * admission and the strip reports are the native side's. What is left is the
 * result vocabulary, and this file's whole job is to refuse to invent one:
 * `apply_graph_commands` answers exactly `rejected`, accepted+`applied` and
 * accepted+`needs-reconcile`, and any other shape is a seam defect that throws
 * rather than passing as a result.
 *
 * ── Errors are refusals, defects throw ────────────────────────────────────
 *
 * A transport failure becomes `rejected` with the error's message. A failure
 * after invocation marks admission unknown; pre-invocation refusals are known.
 * The result keeps the same vocabulary
 * the offline backend's `apply` keeps: the contract has one failure vocabulary,
 * and a caller that must decide whether to engage the native engine reads a
 * reason either way. A live CLAP return removal preserves an exception after
 * submission because the callback might have received it. A malformed answer
 * also throws because the caller cannot act on an unreadable result.
 *
 * ── Material before the batch ────────────────────────────────────────────
 *
 * One kind of material is staged here: a device built from a *sample bank*
 * rather than from its record is refused by `map_device` until that bank is
 * committed, so `registerNativeSampleBanks` runs ahead of the apply and the
 * process-wide memo of what the store holds keeps a second play from paying for
 * the instrument twice.
 *
 * Timeline material is prepared under this backend's exact native consumer
 * lease before every batch. Priming makes decoded bytes available early; the
 * native receipt decides whether another shipment is needed.
 */

import {
    type AudioGraphApplyResult,
    type AudioGraphAttachedCrumbsInstance,
    type AudioGraphAttachedPlugin,
    type AudioGraphCommand,
    type AudioGraphCommandBatch,
    type NativeGrinderModelReceipt,
} from '../../models/AudioGraphBackend';
import { readNativeEngineIncarnation } from '../nativeEngineIncarnation';

import { type NativeGraphTransport } from './nativeGraphTransport';
import { nativeTimelineMaterialLeases } from './nativeTimelineMaterialLeases';
import { readHostedParameterTouchReceipts } from './readHostedParameterTouchReceipts';
import { readNativeStripReports } from './readNativeStripReports';
import { registerNativeSampleBanks, type AcquireNativeSampleBank } from './registerNativeSampleBanks';
import { releaseNativeSampleBankClaims } from './releaseNativeSampleBankClaims';
import { type NativeGraphWireCommand } from './serializeAudioGraphCommand';
import { serializeAudioGraphCommandBatch } from './serializeAudioGraphCommandBatch';

export const NATIVE_LIVE_BACKEND_ID = 'native/live';

type DetectorAdmission = Readonly<{
    command: Extract<
        NativeGraphWireCommand,
        {
            kind:
                | 'connect-clap-detector'
                | 'disconnect-clap-detector'
                | 'connect-vst3-detector'
                | 'disconnect-vst3-detector';
        }
    >;
    validate: () => void;
}>;

export type NativeLiveGraphBackendDeps = Readonly<{
    /**
     * The command carrier: `createDesktopNativeGraphTransport()` in
     * production, a stub in tests. Everything with a law in it happens on this
     * side of it.
     */
    transport: NativeGraphTransport;
    materialOwner?: ReturnType<typeof nativeTimelineMaterialLeases.captureOwner>;
    /** Capture per-apply authority before queued material preparation can yield. */
    captureNativeAdmission?: (batch: AudioGraphCommandBatch) => (() => void) | undefined;
    /**
     * Leases the decoded bank one device's `sampleBankKey` names, so the batch
     * can stage it before the engine is asked to map that device. Absent in a
     * caller whose producer emits no bank-carrying device, which then stages
     * nothing.
     */
    acquireNativeSampleBank?: AcquireNativeSampleBank;
    /**
     * Told after every batch the engine applied, except a whole-topology
     * replacement, which starts a session rather than continuing one. It must
     * not await anything this backend is still applying.
     */
    onBatchApplied?: () => void;
}>;

/**
 * A refusal, with whatever the call attached before refusing.
 *
 * The default is the honest answer for every refusal this module raises
 * itself — a transport that never reached the engine, a disposed backend —
 * because no such call ran an attach. Only a refusal read back from a payload
 * can carry one.
 */
function rejected(
    reason: string,
    attachedCrumbs: readonly AudioGraphAttachedCrumbsInstance[] = []
): Extract<AudioGraphApplyResult, { application: 'not-applied' }> {
    return { acceptance: 'rejected', application: 'not-applied', reason, attachedCrumbs };
}

class UnconfirmedLiveDisconnect extends Error {
    constructor(error: unknown) {
        super(reasonOf(error), { cause: error });
    }
}

async function submitGraphCommands(
    transport: NativeGraphTransport,
    batch: ReturnType<typeof serializeAudioGraphCommandBatch>
): Promise<unknown> {
    try {
        return await transport.applyGraphCommands({ batch });
    } catch (error) {
        if (
            batch.commands.some(
                (command) =>
                    command.kind === 'disconnect-live-clap-aux-return' ||
                    command.kind === 'disconnect-live-vst3-aux-return'
            )
        ) {
            // The callback could have detached the return before the IPC response failed.
            throw new UnconfirmedLiveDisconnect(error);
        }
        throw error;
    }
}

function canRejectAfterMaterialClosed(batch: AudioGraphCommandBatch): boolean {
    return !batch.commands.some(
        (command) =>
            (command.kind === 'disconnect-clap-aux-return' || command.kind === 'disconnect-vst3-aux-return') &&
            command.connectedBatch !== undefined
    );
}

function reasonOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function refusalForError(error: unknown, admissionUnknown: boolean): AudioGraphApplyResult {
    const refusal = rejected(reasonOf(error));
    return admissionUnknown ? { ...refusal, admissionUnknown: true } : refusal;
}

function handleClosedConsumerError(input: {
    error: unknown;
    closed: boolean;
    admissionUnknown: boolean;
}): AudioGraphApplyResult {
    if (input.closed) {
        return refusalForError(input.error, input.admissionUnknown);
    }
    throw input.error;
}

function readNumber(value: unknown, field: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new TypeError(`apply_graph_commands answered a malformed ${field}: ${JSON.stringify(value)}`);
    }
    return value;
}

/**
 * Read the instances `apply_graph_commands` says its engine start took over.
 *
 * Absent is empty, not malformed: the field is carried only by an applied batch
 * that ran a start, and a payload without one attached nothing. An entry that
 * does not name an instance is dropped rather than guessed at.
 */
function readAttachedPlugins(value: unknown): readonly AudioGraphAttachedPlugin[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.flatMap((entry) => {
        const attached = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : null;
        const instanceId = attached?.instanceId;
        if (typeof instanceId !== 'string') {
            return [];
        }
        return [{ instanceId }];
    });
}

/**
 * Read the Crumbs instances the same applied batch says its engine start took
 * over, under the same rule: absent is empty, and an entry naming no instance
 * is dropped rather than guessed at.
 *
 * A Crumbs instance is named by the device's own id, because that is the id the
 * renderer created it with, so these ids join the hosted plugins' in one attach
 * set without colliding with them.
 */
function readAttachedCrumbsInstances(value: unknown): readonly AudioGraphAttachedCrumbsInstance[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.flatMap((entry) => {
        const attached = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : null;
        const instanceId = attached?.instanceId;
        if (typeof instanceId !== 'string') {
            return [];
        }
        return [{ instanceId }];
    });
}

function nativeIdentity(value: unknown): value is string {
    return (
        typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 18_446_744_073_709_551_615n
    );
}

function readGrinderReceipts(value: unknown): readonly NativeGrinderModelReceipt[] {
    if (!Array.isArray(value) || value.length > 16) {
        throw new Error('Native NAM model receipts are missing or exceed the limit');
    }
    const receipts: NativeGrinderModelReceipt[] = [];
    for (const raw of value) {
        if (typeof raw !== 'object' || raw === null) {
            throw new Error('Native NAM model receipt is malformed');
        }
        const row = raw as Record<string, unknown>;
        if (
            typeof row.trackId !== 'string' ||
            typeof row.deviceId !== 'string' ||
            typeof row.requestId !== 'string' ||
            !row.requestId ||
            row.requestId.length > 128 ||
            !nativeIdentity(row.engineId) ||
            !nativeIdentity(row.targetGeneration) ||
            typeof row.contentHash !== 'string' ||
            !/^[0-9a-f]{64}$/.test(row.contentHash)
        ) {
            throw new Error('Native NAM model receipt identity is malformed');
        }
        if (receipts.some((old) => old.deviceId === row.deviceId)) {
            throw new Error('Native NAM duplicate model receipt');
        }
        receipts.push({
            trackId: row.trackId,
            deviceId: row.deviceId,
            requestId: row.requestId,
            engineId: row.engineId,
            targetGeneration: row.targetGeneration,
            contentHash: row.contentHash,
        });
    }
    return receipts;
}

function readNativeModelAdmission(
    payload: Record<string, unknown>,
    batch: AudioGraphCommandBatch,
    result: Extract<AudioGraphApplyResult, { application: 'applied' }>
): AudioGraphApplyResult {
    const wire = serializeAudioGraphCommandBatch(batch);
    if (wire.schemaVersion !== 2) {
        if (nativeIdentity(payload.engineId)) {
            return { ...result, engineId: payload.engineId };
        }
        return result;
    }
    const admitted = payload.admittedBatch;
    if (
        !nativeIdentity(payload.engineId) ||
        typeof admitted !== 'number' ||
        !Number.isSafeInteger(admitted) ||
        admitted < 1
    ) {
        throw new Error('Native NAM engine identity or fence is invalid');
    }
    const grinderModels = readGrinderReceipts(payload.grinderModels);
    const expected: { trackId: string; deviceId: string; requestId: string }[] = [];
    for (const command of wire.commands) {
        if (command.kind === 'set-grinder-model') {
            expected.push(command);
        }
        if (command.kind === 'create-track-strip' || command.kind === 'create-bus-strip') {
            const trackId = command.kind === 'create-track-strip' ? command.trackId : command.busId;
            for (const device of command.devices) {
                if (device.grinderModel) {
                    expected.push({ trackId, deviceId: device.id, requestId: device.grinderModel.requestId });
                }
            }
        }
        if (command.kind === 'insert-device' && command.device.grinderModel) {
            expected.push({
                trackId: command.trackId,
                deviceId: command.device.id,
                requestId: command.device.grinderModel.requestId,
            });
        }
    }
    if (
        grinderModels.length !== expected.length ||
        expected.some(
            (target) =>
                !grinderModels.some(
                    (receipt) =>
                        receipt.engineId === payload.engineId &&
                        receipt.trackId === target.trackId &&
                        receipt.deviceId === target.deviceId &&
                        receipt.requestId === target.requestId
                )
        )
    ) {
        throw new Error('Native NAM admission did not report every requested model');
    }
    return { ...result, engineId: payload.engineId, grinderModels };
}

/**
 * Read `apply_graph_commands`'s mirror of {@link AudioGraphApplyResult}.
 *
 * The correlation is echoed verbatim by the native side, so it is carried back
 * only when the batch itself asked for one — restating it from the request
 * would make an echo the caller can no longer distinguish from a claim.
 */
function readOptionalLoopEnabled(value: unknown): { loopEnabled?: boolean } {
    if (typeof value === 'boolean') {
        return { loopEnabled: value };
    }
    return {};
}

function readPhaseFallback(
    payload: Record<string, unknown>
): { phaseFallback: 'capacity'; phaseFallbackFence: number } | null {
    if (payload.phaseFallback === undefined && payload.phaseFallbackFence === undefined) {
        return null;
    }
    if (
        payload.phaseFallback !== 'capacity' ||
        typeof payload.phaseFallbackFence !== 'number' ||
        !Number.isSafeInteger(payload.phaseFallbackFence) ||
        payload.phaseFallbackFence < 0
    ) {
        throw new Error('Native phase transition returned a contradictory refusal');
    }
    return { phaseFallback: 'capacity', phaseFallbackFence: payload.phaseFallbackFence };
}

function readPhaseRefusal(
    payload: Record<string, unknown>
): Extract<AudioGraphApplyResult, { application: 'not-applied' }> {
    if (
        payload.application !== 'not-applied' ||
        'admittedBatch' in payload ||
        'engineIncarnation' in payload ||
        'engineId' in payload ||
        'loopEnabled' in payload ||
        'authoredLoopFramesMatch' in payload ||
        'phaseContinuityQualified' in payload ||
        'admissionUnknown' in payload
    ) {
        throw new Error('Native phase transition returned a contradictory refusal');
    }
    const result = rejected(
        typeof payload.reason === 'string' ? payload.reason : 'refused without a reason',
        readAttachedCrumbsInstances(payload.attachedCrumbs)
    );
    const fallback = readPhaseFallback(payload);
    if (fallback) {
        return { ...result, ...fallback };
    }
    return result;
}

type NativeReceiptContext = Readonly<{
    correlation: { correlation?: AudioGraphCommandBatch['correlation'] };
    reports: ReturnType<typeof readNativeStripReports>;
    runtimeRevision: number;
}>;

function readAppliedReceipt(
    payload: Record<string, unknown>,
    batch: AudioGraphCommandBatch,
    context: NativeReceiptContext
): AudioGraphApplyResult {
    const { correlation, reports, runtimeRevision } = context;
    // Optional on the wire and optional here: the native side omits it for
    // any outcome whose fence the engine will never drain, and a default
    // stood in for it would be a number promising a drain that is not
    // coming.
    const admitted = payload.admittedBatch;
    const admittedBatch = typeof admitted === 'number' && Number.isFinite(admitted) ? { admittedBatch: admitted } : {};
    const incarnation = readNativeEngineIncarnation(payload.engineIncarnation);
    const identity: { engineIncarnation?: string } = {};
    if (incarnation !== undefined) {
        identity.engineIncarnation = incarnation;
    }
    const authored: { authoredLoopFramesMatch?: boolean } = {};
    if (typeof payload.authoredLoopFramesMatch === 'boolean') {
        authored.authoredLoopFramesMatch = payload.authoredLoopFramesMatch;
    }
    const result: Extract<AudioGraphApplyResult, { application: 'applied' }> = {
        acceptance: 'accepted',
        application: 'applied',
        ...correlation,
        runtimeRevision,
        ...admittedBatch,
        ...readOptionalLoopEnabled(payload.loopEnabled),
        ...authored,
        ...identity,
        reports,
        ...readHostedParameterTouchReceipts(payload.hostedParameterTouches, batch),
        attachedPlugins: readAttachedPlugins(payload.attachedPlugins),
        attachedCrumbs: readAttachedCrumbsInstances(payload.attachedCrumbs),
    };
    if (
        typeof payload.phaseContinuityQualified === 'boolean' &&
        payload.phaseFallback === undefined &&
        payload.phaseFallbackFence === undefined
    ) {
        return readNativeModelAdmission(payload, batch, {
            ...result,
            phaseContinuityQualified: payload.phaseContinuityQualified,
        });
    }
    return readNativeModelAdmission(payload, batch, result);
}

function readPartialReceipt(payload: Record<string, unknown>, context: NativeReceiptContext): AudioGraphApplyResult {
    const { correlation, reports, runtimeRevision } = context;
    const reason = payload.reason;
    return {
        acceptance: 'accepted',
        application: 'needs-reconcile',
        // Whether compensation was even attempted is the native side's own
        // report; a reader that assumed one would claim a graph was restored
        // that nothing ever restored.
        compensation: payload.compensation === 'failed' ? 'failed' : 'not-attempted',
        ...correlation,
        reason: typeof reason === 'string' ? reason : 'partially applied without a reason',
        runtimeRevision,
        reports,
        attachedCrumbs: readAttachedCrumbsInstances(payload.attachedCrumbs),
    };
}

function readRefusedReceipt(payload: Record<string, unknown>, batch: AudioGraphCommandBatch): AudioGraphApplyResult {
    const reason = payload.reason;
    const phaseRequested = batch.commands.some(
        (command) => command.kind === 'set-transport-maps' && command.phaseContinuity !== undefined
    );
    if (phaseRequested) {
        return readPhaseRefusal(payload);
    }
    return rejected(
        typeof reason === 'string' ? reason : 'refused without a reason',
        readAttachedCrumbsInstances(payload.attachedCrumbs)
    );
}

function readAppliedResult(value: unknown, batch: AudioGraphCommandBatch): AudioGraphApplyResult {
    const payload = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
    if (payload?.acceptance === 'rejected') {
        return readRefusedReceipt(payload, batch);
    }
    // The outcome is decided before any of its payload is read, so an answer
    // in no known shape is reported as the unknown outcome it is rather than as
    // whichever field a half-read outcome happened to miss.
    if (
        payload?.acceptance !== 'accepted' ||
        (payload.application !== 'applied' && payload.application !== 'needs-reconcile')
    ) {
        throw new Error(`apply_graph_commands answered an unknown outcome: ${JSON.stringify(value)}`);
    }
    const correlation = batch.correlation ? { correlation: batch.correlation } : {};
    const reports = readNativeStripReports(payload.reports, 'apply_graph_commands');
    const runtimeRevision = readNumber(payload.runtimeRevision, 'runtimeRevision');
    const context = { correlation, reports, runtimeRevision };
    if (payload.application === 'applied') {
        return readAppliedReceipt(payload, batch, context);
    }
    return readPartialReceipt(payload, context);
}

type NativeRollTransport = Readonly<{
    positionSeconds: number;
    locate?: boolean;
    monitorShadowed?: boolean;
    /**
     * Commands that ride the roll's own batch, after its `set-transport`: the
     * engine banks them in the drain that rolls it, so they land behind every
     * release the roll's locate owes.
     */
    followingCommands?: readonly AudioGraphCommand[];
}>;

function createNativeRollBatch(transport: NativeRollTransport): AudioGraphCommandBatch {
    const { monitorShadowed, followingCommands = [], ...position } = transport;
    const roll: AudioGraphCommand = { kind: 'set-transport', playing: true, ...position };
    if (monitorShadowed === undefined) {
        return { schemaVersion: 1, commands: [roll, ...followingCommands] };
    }
    return {
        schemaVersion: 1,
        commands: [{ kind: 'set-monitor-shadow', shadowed: monitorShadowed }, roll, ...followingCommands],
    };
}

function announceApplied(
    onBatchApplied: (() => void) | undefined,
    batch: AudioGraphCommandBatch,
    result: AudioGraphApplyResult
): AudioGraphApplyResult {
    if (result.application === 'applied' && !batch.replaceTopology) {
        onBatchApplied?.();
    }
    return result;
}

function finalizeTempoLoopAdmission(batch: AudioGraphCommandBatch): AudioGraphCommandBatch {
    if (batch.nativeLiveTempoLoopAdmission?.() !== 'notApplicable') {
        return batch;
    }
    return {
        ...batch,
        commands: batch.commands.map((command): AudioGraphCommand => {
            if (command.kind === 'set-transport-maps' && command.phaseContinuity) {
                return { kind: 'set-transport-maps', maps: command.maps };
            }
            return command;
        }),
    };
}

function stageSampleBanks(
    transport: NativeGraphTransport,
    acquireNativeSampleBank: AcquireNativeSampleBank | undefined,
    batch: AudioGraphCommandBatch,
    backendId: string
): ReturnType<typeof registerNativeSampleBanks> | undefined {
    if (!acquireNativeSampleBank) {
        return undefined;
    }
    return registerNativeSampleBanks({
        transport,
        commands: batch.commands,
        acquire: acquireNativeSampleBank,
        replaceTopology: batch.replaceTopology,
        backendId,
    });
}

type NativeMaterialConsumer = ReturnType<typeof nativeTimelineMaterialLeases.createConsumer>;
type NativeMaterialClaim = Parameters<NativeMaterialConsumer['assertCurrent']>[0];
type NativeMaterialCapture = ReturnType<NativeMaterialConsumer['capture']>;

type NativeMaterialApplyInput = Readonly<{
    transport: NativeLiveGraphBackendDeps['transport'];
    acquireNativeSampleBank: NativeLiveGraphBackendDeps['acquireNativeSampleBank'];
    material: NativeMaterialConsumer;
    claimBackendId: string;
    batch: AudioGraphCommandBatch;
    captured: NativeMaterialCapture;
    validateAdmission: (() => void) | undefined;
    finalizeTransport?: () => NativeRollTransport;
    detector?: DetectorAdmission;
    admission: { unknown: boolean };
}>;

async function applyNativeMaterialBatch(input: NativeMaterialApplyInput): Promise<AudioGraphApplyResult> {
    const {
        transport,
        acquireNativeSampleBank,
        material,
        claimBackendId,
        batch,
        captured,
        validateAdmission,
        detector,
        admission,
    } = input;
    let { finalizeTransport } = input;

    let claim: NativeMaterialClaim;
    try {
        claim = await material.prepare(batch.commands, batch.replaceTopology, captured);
    } catch (error) {
        return rejected(reasonOf(error));
    }
    let retained = false;
    try {
        const bankStage = stageSampleBanks(transport, acquireNativeSampleBank, batch, claimBackendId);
        if (bankStage) {
            await bankStage;
        }
        material.assertOpen();
        let admittedBatch = batch;
        let raw: unknown;
        let dispatchingDetector = false;
        try {
            validateAdmission?.();
            if (finalizeTransport) {
                // This callback belongs only to this apply. Consume it
                // before calling it, including a refusal that throws.
                const finalize = finalizeTransport;
                finalizeTransport = undefined;
                admittedBatch = createNativeRollBatch(finalize());
            }
            material.assertCurrent(claim);
            admittedBatch = finalizeTempoLoopAdmission(admittedBatch);
            const serialized = serializeAudioGraphCommandBatch(admittedBatch, claim);
            if (detector) {
                detector.validate();
                dispatchingDetector = true;
                admission.unknown = true;
                raw = await transport.applyGraphCommands({
                    batch: { ...serialized, commands: [detector.command] },
                });
            } else {
                admission.unknown = true;
                raw = await submitGraphCommands(transport, serialized);
            }
        } catch (error) {
            if (dispatchingDetector) {
                throw error;
            }
            if (error instanceof UnconfirmedLiveDisconnect) {
                throw error;
            }
            return refusalForError(error, admission.unknown);
        }
        const result = readAppliedResult(raw, admittedBatch);
        admission.unknown = result.application !== 'not-applied';
        // A native fence is an admission fact even if this handle
        // closed while IPC was pending. Never recast it as not-applied.
        if (result.acceptance === 'accepted' && !material.isClosed()) {
            await material.accept(claim);
            retained = true;
        }
        return result;
    } finally {
        if (!retained) {
            await material.decline(claim);
        }
    }
}

export function createNativeLiveGraphBackend(deps: NativeLiveGraphBackendDeps) {
    const { transport, acquireNativeSampleBank } = deps;
    let disposed = false;
    const material = nativeTimelineMaterialLeases.createConsumer(transport, deps.materialOwner, 'live');
    /**
     * This instance's own name in {@link claimedNativeSampleBankKeysByBackend},
     * suffixed with a per-instance token rather than reused as the public
     * `backendId`: a held instrument can swap live backends mid-roll (#4203),
     * so two instances of this same implementation can be claiming banks at
     * once, and the public id names the implementation for diagnostics and
     * parity reports, not one running instance of it. Claims only — nothing
     * that reads `backendId` off this backend compares it to this value.
     */
    const claimBackendId = `${NATIVE_LIVE_BACKEND_ID}:${crypto.randomUUID()}`;

    async function apply(
        batch: AudioGraphCommandBatch,
        finalizeTransport?: () => NativeRollTransport,
        detector?: DetectorAdmission
    ): Promise<AudioGraphApplyResult> {
        if (disposed) {
            return rejected('backend disposed');
        }
        if (batch.schemaVersion !== 1) {
            return rejected(`unsupported command schema version ${String(batch.schemaVersion)}`);
        }
        const validateAdmission = deps.captureNativeAdmission?.(batch);
        let captured: NativeMaterialCapture;
        try {
            captured = material.capture(batch.commands);
        } catch (error) {
            return rejected(reasonOf(error));
        }
        const admission = { unknown: false };
        return material
            .run(() =>
                applyNativeMaterialBatch({
                    transport,
                    acquireNativeSampleBank,
                    material,
                    claimBackendId,
                    batch,
                    captured,
                    validateAdmission,
                    finalizeTransport,
                    detector,
                    admission,
                })
            )
            .catch((error: unknown) =>
                handleClosedConsumerError({
                    error,
                    closed: material.isClosed() && canRejectAfterMaterialClosed(batch),
                    admissionUnknown: admission.unknown,
                })
            );
    }

    return {
        backendId: NATIVE_LIVE_BACKEND_ID,
        get disposed(): boolean {
            return disposed;
        },
        async apply(batch: AudioGraphCommandBatch): Promise<AudioGraphApplyResult> {
            return announceApplied(deps.onBatchApplied, batch, await apply(batch));
        },
        applyClapDetector(admission: DetectorAdmission): Promise<AudioGraphApplyResult> {
            return apply({ schemaVersion: 1, commands: [] }, undefined, admission);
        },
        applyVst3Detector(admission: DetectorAdmission): Promise<AudioGraphApplyResult> {
            return apply({ schemaVersion: 1, commands: [] }, undefined, admission);
        },
        /** A single roll's final position and carrier handoff, after material preparation. */
        async rollAtFinalAdmission(
            positionSeconds: number,
            finalize: () => NativeRollTransport
        ): Promise<AudioGraphApplyResult> {
            const batch = createNativeRollBatch({ positionSeconds });
            return announceApplied(deps.onBatchApplied, batch, await apply(batch, finalize));
        },

        dispose(): void {
            // The engine is process-wide and outlives this handle: it hosts the
            // plugin runtimes, and stopping it here would retire instances this
            // backend never owned. Disposal closes the handle, nothing else —
            // except this backend's own sample-bank claim, which names nothing
            // once nothing here can send another batch to keep it fresh; a
            // later replacement elsewhere is then free to reclaim a bank this
            // backend used to name.
            disposed = true;
            material.dispose();
            releaseNativeSampleBankClaims(claimBackendId);
        },
    };
}
