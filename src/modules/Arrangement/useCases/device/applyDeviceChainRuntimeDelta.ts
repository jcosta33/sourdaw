import { logger } from '#/infra/logger/appLogger';
import {
    applyRuntimeGraphDelta,
    createRuntimeGraphTopologyFingerprint,
    deactivateTrackStrip,
    getRuntimeGraphRevision,
    getTrackStrip,
    matchesRuntimeDeviceChainTopology,
    mirrorDeviceChainDelta,
} from '#/modules/AudioEngine/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { getAllTracks } from '../../repositories/track/getAllTracks';
import { projectTrackToLiveStrip } from '../projectTrackToLiveStrip';
import { runtimeGraphTopology, type RuntimeGraphTopologyNode } from '../runtimeGraphTopology';

import { getDeviceChainMutationTrackId } from './getDeviceChainMutationTrackId';
import { hasLiveProjectHostTrack } from './hasLiveProjectHostTrack';

import type { Track } from '../../stores/trackStore';

const LIVE_SOURCE_STRIP_MISMATCH_REASON = 'Live source strip does not match the compiled device-chain delta';
const PLAYBACK_LIVE_SOURCE_STRIP_MISMATCH_REASON =
    'Live source strip does not match the compiled device-chain delta during playback. Stop playback and retry to rebuild the track strip from the project.';

type ApplyDeviceChainRuntimeDeltaInput = Readonly<{
    before: Track;
    after: Track;
    operation: 'add-device' | 'remove-device' | 'reorder-device' | 'replace-device-chain';
    batchContext?: Pick<HandlerValidationContext, 'actions' | 'actionIndex'>;
}>;

/**
 * A compiled delta whose subject left project truth before the delta was
 * submitted. It is void rather than stale: no runtime work is owed for it, and
 * none was attempted.
 */
export type DeviceChainRuntimeDeltaSuperseded = Readonly<{
    acceptance: 'superseded';
    application: 'not-applied';
    reason: string;
}>;

/** A compiled step whose Web Audio obligation is satisfied; its native mirror is still owed. */
export type DeviceChainRuntimeDeltaDischarged = Readonly<{
    acceptance: 'superseded';
    application: 'discharged';
    reason: string;
}>;

export type ApplyDeviceChainRuntimeDeltaResult =
    ReturnType<typeof applyRuntimeGraphDelta> | DeviceChainRuntimeDeltaSuperseded | DeviceChainRuntimeDeltaDischarged;

/**
 * Send the same chain to the rolling native engine, and wait for none of it.
 *
 * A native session is a second carrier, not a second authority: the Web Audio
 * chain is already applied or proven exact by the time this runs. A change the
 * native engine declines is deferred to the next play and said out loud there (#3575).
 * Awaiting it would put a bridge round trip inside a project mutation, and
 * letting it throw would report a runtime-graph failure for a graph that is
 * intact — which is what `postCommitEffect: 'repair'` would then try to fix.
 */
function mirrorNativeDeviceChain(before: Track, after: Track): void {
    void mirrorDeviceChainDelta({ before, after }).catch((error: unknown) => {
        logger.warn(`[Arrangement] the native device-chain mirror for track ${after.id} failed: ${String(error)}`);
    });
}

function hasLaterSameTrackDeviceChainMutation(
    context: ApplyDeviceChainRuntimeDeltaInput['batchContext'],
    currentStep: Track
): boolean {
    return (
        context?.actions
            .slice(context.actionIndex + 1)
            .some((action) => getDeviceChainMutationTrackId(action, currentStep) === currentStep.id) ?? false
    );
}

/**
 * Compiles the Arrangement-owned project snapshots into the sole runtime
 * device-topology command. The engine rechecks `after` against current project
 * authority and `before` against the live strip before any AudioNode changes.
 *
 * A delta whose host track is gone from project truth is reported `superseded`
 * instead of being submitted. The runtime end state for a removed track is no
 * strip at all, which the removing action's own deferred teardown owns;
 * submitting the delta anyway makes the engine report a topology mismatch for a
 * removal that already happened. Consecutive same-track mutations in one batch
 * compose the earliest live `before` directly to final project truth. Any
 * project divergence without that batch proof stays a genuine, loud mismatch.
 * A Web Audio step is discharged only when AudioEngine proves the persistent
 * chain already equals that authoritative target. Its complete native chain
 * still needs the existing apply-or-defer mirror, including note-scheduled devices.
 */
export function applyDeviceChainRuntimeDelta({
    before,
    after,
    operation,
    batchContext,
}: ApplyDeviceChainRuntimeDeltaInput): ApplyDeviceChainRuntimeDeltaResult {
    if (!hasLiveProjectHostTrack(after.id)) {
        return Object.freeze({
            acceptance: 'superseded' as const,
            application: 'not-applied' as const,
            reason: `Track ${after.id} left project truth before its ${operation} delta was submitted`,
        });
    }

    const currentOwners = getAllTracks().filter((track) => track.id === after.id);
    const currentTrack = currentOwners.length === 1 ? currentOwners[0] : undefined;
    const compiledAfter = runtimeGraphTopology.createNode(after);
    const compiledAfterIsCurrent = currentTrack ? runtimeGraphTopology.matchesNode(currentTrack, compiledAfter) : false;
    const mayComposeGroupedFinal =
        currentTrack !== undefined &&
        !compiledAfterIsCurrent &&
        hasLaterSameTrackDeviceChainMutation(batchContext, after);
    const authoritativeTrack = compiledAfterIsCurrent || mayComposeGroupedFinal ? currentTrack : undefined;

    return applyProjectedDeviceChainRuntimeDelta({
        before,
        after,
        operation,
        authoritativeTrack,
        mayComposeGroupedFinal,
    });
}

type ProjectedDeviceChainRuntimeDeltaInput = Pick<ApplyDeviceChainRuntimeDeltaInput, 'before' | 'after' | 'operation'> &
    Readonly<{
        authoritativeTrack: Track | undefined;
        mayComposeGroupedFinal: boolean;
    }>;

function isTransportActive(): boolean {
    return transportStore.value?.isPlaying === true || transportStore.value?.isRecording === true;
}

function isStrictlySortedUniqueNonEmptyIds(values: readonly string[]): boolean {
    return values.every(
        (value, index) =>
            typeof value === 'string' && value.length > 0 && (index === 0 || values[index - 1]!.localeCompare(value) < 0)
    );
}

type LiveStripDevice = NonNullable<ReturnType<typeof getTrackStrip>>['deviceNodes'][number];

function buildLiveStripTopologyDevice(
    device: LiveStripDevice,
    seenDeviceIds: Set<string>
): RuntimeGraphTopologyNode['devices'][number] | undefined {
    if (typeof device.deviceId !== 'string' || device.deviceId.length === 0 || seenDeviceIds.has(device.deviceId)) {
        return undefined;
    }
    if (typeof device.type !== 'string' || device.type.length === 0) {
        return undefined;
    }
    if (
        device.externalInstanceId !== undefined &&
        (typeof device.externalInstanceId !== 'string' || device.externalInstanceId.length === 0)
    ) {
        return undefined;
    }
    if (
        device.parameterIds !== undefined &&
        (!Array.isArray(device.parameterIds) || !isStrictlySortedUniqueNonEmptyIds(device.parameterIds))
    ) {
        return undefined;
    }

    seenDeviceIds.add(device.deviceId);
    return {
        id: device.deviceId,
        type: device.type,
        ...(device.externalInstanceId !== undefined ? { externalInstanceId: device.externalInstanceId } : {}),
        parameterIds: device.parameterIds ? [...device.parameterIds] : [],
    };
}

function buildLiveStripTopologyNode(
    trackId: string,
    kind: Track['kind'],
    strip: NonNullable<ReturnType<typeof getTrackStrip>>
): RuntimeGraphTopologyNode | undefined {
    if (!Array.isArray(strip.deviceNodes)) {
        return undefined;
    }

    const seenDeviceIds = new Set<string>();
    const devices: RuntimeGraphTopologyNode['devices'][number][] = [];
    for (const device of strip.deviceNodes) {
        const compiled = buildLiveStripTopologyDevice(device, seenDeviceIds);
        if (compiled === undefined) {
            return undefined;
        }
        devices.push(compiled);
    }

    return { id: trackId, kind, devices };
}

function rejectLiveSourceMismatchDuringPlayback(): ApplyDeviceChainRuntimeDeltaResult {
    return Object.freeze({
        acceptance: 'rejected' as const,
        application: 'not-applied' as const,
        reason: PLAYBACK_LIVE_SOURCE_STRIP_MISMATCH_REASON,
    });
}

function initializeRebuiltTrackStrip(before: Track, authoritativeTrack: Track): ApplyDeviceChainRuntimeDeltaResult {
    const initialized = projectTrackToLiveStrip({ trackId: authoritativeTrack.id }) ?? {
        acceptance: 'rejected' as const,
        application: 'not-applied' as const,
        reason: `Cannot initialize device runtime strip for track ${authoritativeTrack.id}`,
    };
    if (initialized.acceptance === 'accepted' && initialized.application === 'applied') {
        mirrorNativeDeviceChain(before, authoritativeTrack);
    }
    return initialized;
}

function reconcileStoppedMismatchedStrip(
    before: Track,
    authoritativeTrack: Track,
    authoritativeAfter: RuntimeGraphTopologyNode,
    liveStrip: NonNullable<ReturnType<typeof getTrackStrip>>
): ApplyDeviceChainRuntimeDeltaResult {
    const liveBefore = buildLiveStripTopologyNode(authoritativeTrack.id, authoritativeAfter.kind, liveStrip);
    if (liveBefore !== undefined) {
        const replaceResult = applyRuntimeGraphDelta({
            schemaVersion: 1,
            command: 'replace-track-device-chain',
            correlation: {
                appRevision: getRuntimeGraphRevision(),
                projectRevision: captureProjectRevision(),
            },
            operation: 'replace-device-chain',
            before: liveBefore,
            after: authoritativeAfter,
            parameters: [],
        });
        if (replaceResult.acceptance !== 'accepted' || replaceResult.application !== 'applied') {
            return replaceResult;
        }
        return initializeRebuiltTrackStrip(before, authoritativeTrack);
    }

    deactivateTrackStrip(authoritativeTrack.id);
    return initializeRebuiltTrackStrip(before, authoritativeTrack);
}

function applyProjectedDeviceChainRuntimeDelta({
    before,
    after,
    operation,
    authoritativeTrack,
    mayComposeGroupedFinal,
}: ProjectedDeviceChainRuntimeDeltaInput): ApplyDeviceChainRuntimeDeltaResult {
    const compiledBefore = runtimeGraphTopology.createWebAudioNode(before);
    const authoritativeAfter = runtimeGraphTopology.createWebAudioNode(authoritativeTrack ?? after);
    const projectedChainUnchanged =
        createRuntimeGraphTopologyFingerprint(compiledBefore) ===
        createRuntimeGraphTopologyFingerprint(authoritativeAfter);
    const liveStrip = getTrackStrip(after.id);
    const liveMatches =
        authoritativeTrack !== undefined &&
        liveStrip !== undefined &&
        matchesRuntimeDeviceChainTopology(authoritativeAfter);

    // A committed track may be missing its strip after import. Build its full
    // current projection once, including the native mirror, before any delta.
    if (authoritativeTrack !== undefined && liveStrip === undefined) {
        return initializeRebuiltTrackStrip(before, authoritativeTrack);
    }

    // An instrument-only mutation owes no AudioNode edit once its live strip
    // exists, but a divergent strip must still reject during playback or
    // reconcile while stopped.
    if (projectedChainUnchanged) {
        if (authoritativeTrack === undefined) {
            return Object.freeze({
                acceptance: 'rejected' as const,
                application: 'not-applied' as const,
                reason: 'Runtime graph delta does not match the current project topology',
            });
        }
        if (!liveMatches) {
            if (isTransportActive()) {
                return rejectLiveSourceMismatchDuringPlayback();
            }
            if (liveStrip !== undefined) {
                return reconcileStoppedMismatchedStrip(before, authoritativeTrack, authoritativeAfter, liveStrip);
            }
            return rejectLiveSourceMismatchDuringPlayback();
        }
        mirrorNativeDeviceChain(before, authoritativeTrack);
        return Object.freeze({
            acceptance: 'superseded' as const,
            application: 'discharged' as const,
            reason: `Web Audio device chain is unchanged for track ${after.id}`,
        });
    }

    if (liveMatches && authoritativeTrack !== undefined) {
        mirrorNativeDeviceChain(before, authoritativeTrack);
        return Object.freeze({
            acceptance: 'superseded' as const,
            application: 'discharged' as const,
            reason: `Live Web Audio already matches the authoritative final device chain for track ${after.id}`,
        });
    }

    const result = applyRuntimeGraphDelta({
        schemaVersion: 1,
        command: 'replace-track-device-chain',
        correlation: {
            appRevision: getRuntimeGraphRevision(),
            projectRevision: captureProjectRevision(),
        },
        operation: mayComposeGroupedFinal ? 'replace-device-chain' : operation,
        before: compiledBefore,
        after: authoritativeAfter,
        parameters: [],
    });
    if (
        result.acceptance === 'rejected' &&
        result.reason === LIVE_SOURCE_STRIP_MISMATCH_REASON &&
        authoritativeTrack !== undefined &&
        liveStrip !== undefined
    ) {
        if (isTransportActive()) {
            return rejectLiveSourceMismatchDuringPlayback();
        }
        return reconcileStoppedMismatchedStrip(before, authoritativeTrack, authoritativeAfter, liveStrip);
    }
    // Only a delta Web Audio actually applied: a rejected or half-applied one
    // leaves the two carriers to be reconciled by the repair the result already
    // asks for, and mirroring it would put a chain on the native engine that
    // the Web Audio graph does not have.
    if (result.acceptance === 'accepted' && result.application === 'applied' && authoritativeTrack !== undefined) {
        mirrorNativeDeviceChain(before, authoritativeTrack);
    }
    return result;
}
