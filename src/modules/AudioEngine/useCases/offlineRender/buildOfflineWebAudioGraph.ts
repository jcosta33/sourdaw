import { findActiveVcaTrack, type SendAuditionFeederPlan, type Track } from '#/modules/Arrangement/stores';
import { automationSlewTickSecondsForGrain } from '#/utils/automationSlew';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

import { createExportError } from '../../errors/ExportError';
import { type AudioGraphApplyResult, type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { connectOfflineSidechainRoutes } from '../../repositories/offlineRouting/connectOfflineSidechainRoutes';
import { panLawState } from '../engineAccess/panLawState';
import { getCompensationDelay } from '../latencyCompensation/compensation/getCompensationDelay';
import { getSidechainKeyDelay } from '../latencyCompensation/compensation/getSidechainKeyDelay';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { buildActiveVcaTrackCommands } from './buildActiveVcaTrackCommands';
import { type captureOfflineRenderInput } from './captureOfflineRenderInput';
import { checkCancel } from './checkCancel';
import { collectDisabledOutputSinks } from './collectDisabledOutputSinks';
import { composeOfflineStripLevel } from './composeOfflineStripLevel';
import { connectOfflineToasterPadRoutes } from './connectOfflineToasterPadRoutes';
import { createDisabledSinkStripCommand } from './createDisabledSinkStripCommand';
import { createOfflineAdjustmentBusChain } from './createOfflineAdjustmentBusChain';
import { type WebAudioOfflineBackend } from './createWebAudioOfflineBackend';
import { resolveTrackAdjustmentComposition } from './offlineAdjustmentLayers';
import { prepareOfflineContext } from './prepareOfflineContext';
import { projectMixdownRenderEndBeat } from './projectMixdownRenderEndBeat';
import { readOfflineAdjustmentLayerSnapshot } from './readOfflineAdjustmentLayerSnapshot';
import { type resolveOfflineMixPlan } from './resolveOfflineMixPlan';
import { resolveOutputTarget } from './resolveOutputTarget';
import { scheduleOfflineAdjustmentCurves } from './scheduleOfflineAdjustmentCurves';
import { type OfflineBusStrip, type OfflineRenderOptions, type OfflineTrackStrip } from './types';
import { wireAdjustmentBusChain } from './wireAdjustmentBusChain';

type GraphInput = {
    input: ReturnType<typeof captureOfflineRenderInput>;
    plan: ReturnType<typeof resolveOfflineMixPlan>;
    offlineCtx: OfflineAudioContext;
    backend: WebAudioOfflineBackend;
    /** Where a strip routed to `master` lands — the adjustment chains rewire that edge. */
    masterNode: AudioNode;
    onWarning?: OfflineRenderOptions['onWarning'];
    /** Stops this render alone, without the process-wide export cancel flag. */
    abortSignal?: AbortSignal;
};

/**
 * Fail the export when a batch was not applied whole.
 *
 * Before the seam existed a strip could not fail to appear: `createOfflineTrackStrip`
 * either returned one or threw, and a throw failed the export. A backend can
 * instead *refuse* — a schema mismatch, a stale correlation, a command it does
 * not implement — and a refusal read as "no strip" would drop the track out of
 * the render and hand the user a file quietly missing it. A refused routing
 * batch is worse still: the strip exists, nothing reaches it, and the mix is
 * silently short one track.
 */
function assertBatchApplied(result: AudioGraphApplyResult, attempt: string): void {
    if (result.application === 'applied') {
        return;
    }
    throw createExportError(`The audio backend refused to ${attempt}: ${result.reason}`);
}

async function routeDisabledOutputSinks({
    backend,
    disabledSinks,
    trackStripsById,
}: {
    backend: WebAudioOfflineBackend;
    disabledSinks: readonly Track[];
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>;
}): Promise<void> {
    for (const sink of disabledSinks) {
        if (!trackStripsById.has(sink.id)) {
            continue;
        }
        const routingResult = await backend.apply({
            schemaVersion: 1,
            commands: [{ kind: 'set-track-output', trackId: sink.id, target: { kind: 'master' } }],
        });
        assertBatchApplied(routingResult, `route the output of disabled sink track "${sink.name}"`);
    }
}

async function routeOfflineStrips(
    { backend, plan }: GraphInput,
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>,
    busStripsById: ReadonlyMap<string, OfflineBusStrip>,
    disabledSinks: readonly Track[]
) {
    const { allRenderableTracks } = plan;
    const disabledSinkIds = new Set(disabledSinks.map((sink) => sink.id));
    const sendAutomationParamsByTrack = new Map<string, ReadonlyMap<string, AudioParam>>();
    for (const track of allRenderableTracks) {
        if (!trackStripsById.has(track.id)) {
            continue;
        }

        // Which of the three destinations an output id names is decided
        // here, from the strips this render actually built, exactly as the
        // inline routing decided it: a bus first, then a track, then master.
        const outputTarget = resolveOutputTarget({
            outputId: track.outputId,
            busStripIds: busStripsById,
            trackStripIds: trackStripsById,
        });

        const allowedSends = plan.sendAudition.allowedSendBusIdsByTrackId.get(track.id);
        const routingResult = await backend.apply({
            schemaVersion: 1,
            commands: [
                { kind: 'set-track-output', trackId: track.id, target: outputTarget },
                ...track.sends
                    .filter((send) => !disabledSinkIds.has(send.busId))
                    .map((send): AudioGraphCommand => {
                        let tap: 'pre-fader' | 'post-fader' = 'post-fader';
                        if (send.preFader) {
                            tap = 'pre-fader';
                        }
                        const base = {
                            kind: 'add-send' as const,
                            trackId: track.id,
                            busId: send.busId,
                            tap,
                            level: send.level,
                        };
                        if (allowedSends && !allowedSends.has(send.busId)) {
                            return { ...base, soloGated: true };
                        }
                        return base;
                    }),
            ],
        });
        assertBatchApplied(routingResult, `route the output and sends of track "${track.name}"`);
        const sendAutomationParams = backend.getSendAutomationParams(track.id);
        if (sendAutomationParams) {
            sendAutomationParamsByTrack.set(track.id, sendAutomationParams);
        }
    }

    await routeDisabledOutputSinks({ backend, disabledSinks, trackStripsById });
    return sendAutomationParamsByTrack;
}

function resolveAdjustmentTargetNode(input: {
    outputId: string | null | undefined;
    busStripsById: ReadonlyMap<string, OfflineBusStrip>;
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>;
    masterNode: AudioNode;
}): AudioNode {
    const { outputId, busStripsById, trackStripsById, masterNode } = input;
    const outputTarget = resolveOutputTarget({
        outputId,
        busStripIds: busStripsById,
        trackStripIds: trackStripsById,
    });
    if (outputTarget.kind === 'bus') {
        return busStripsById.get(outputTarget.busId)?.gainNode ?? masterNode;
    }
    if (outputTarget.kind === 'track') {
        return trackStripsById.get(outputTarget.trackId)?.inputNode ?? masterNode;
    }
    return masterNode;
}

function insertTrackAdjustmentBusChain({
    offlineCtx,
    backend,
    track,
    strip,
    steadyDsp,
    busStripsById,
    trackStripsById,
    masterNode,
    sum,
}: {
    offlineCtx: OfflineAudioContext;
    backend: WebAudioOfflineBackend;
    track: Track;
    strip: OfflineTrackStrip;
    steadyDsp: ReturnType<typeof resolveTrackAdjustmentComposition>['dsp'];
    busStripsById: ReadonlyMap<string, OfflineBusStrip>;
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>;
    masterNode: AudioNode;
    sum: ReturnType<typeof offlineDeterministicSum>;
}): void {
    const outputDelayNode = backend.getOutputDelayNode(track.id);
    const targetNode =
        outputDelayNode ??
        resolveAdjustmentTargetNode({
            outputId: track.outputId,
            busStripsById,
            trackStripsById,
            masterNode,
        });
    try {
        if (outputDelayNode) {
            strip.outputNode.disconnect(outputDelayNode);
        } else {
            sum.disconnect(strip.outputNode, targetNode);
        }
    } catch {
        // The edge `set-track-output` wired is the one being replaced; if
        // it was already gone there is nothing to unwind.
    }
    const buses = createOfflineAdjustmentBusChain({ context: offlineCtx, layers: steadyDsp });
    wireAdjustmentBusChain(strip.outputNode, buses, targetNode, offlineCtx);
}

/**
 * Insert a track's DSP adjustment layers between its strip output and the
 * destination `set-track-output` wired — the offline twin of live's
 * `AdjustmentLayerRuntime` reroute. Post-fader sends tap the strip output
 * directly and are untouched, exactly as live's taps precede the reroute.
 */
function insertAdjustmentBusChains({
    offlineCtx,
    plan,
    backend,
    compositionsByTrackId,
    trackStripsById,
    busStripsById,
    masterNode,
    onWarning,
}: {
    offlineCtx: OfflineAudioContext;
    plan: ReturnType<typeof resolveOfflineMixPlan>;
    backend: WebAudioOfflineBackend;
    compositionsByTrackId: ReadonlyMap<string, ReturnType<typeof resolveTrackAdjustmentComposition>>;
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>;
    busStripsById: ReadonlyMap<string, OfflineBusStrip>;
    masterNode: AudioNode;
    onWarning?: OfflineRenderOptions['onWarning'];
}): void {
    const sum = offlineDeterministicSum(offlineCtx);
    let warnedMovingDsp = false;
    for (const track of plan.allRenderableTracks) {
        if (plan.sendAudition.directOutputMutedTrackIds.has(track.id)) {
            continue;
        }
        const strip = trackStripsById.get(track.id);
        const composition = compositionsByTrackId.get(track.id);
        if (!strip || !composition || composition.dsp.length === 0) {
            continue;
        }
        // A moving blend would need per-block crossfade writes through the
        // live bus node's slewed API; until that exists, a steady layer is
        // rendered and a moving one is skipped — loudly, never silently.
        if (!warnedMovingDsp && composition.dsp.some((layer) => !layer.constant)) {
            warnedMovingDsp = true;
            onWarning?.(
                'A DSP adjustment layer that fades across this export is skipped; only steady layers render offline.'
            );
        }
        // A fully dry layer must keep the direct path. A new bus slews its dry gain up from silence.
        const steadyDsp = composition.dsp.filter((layer) => layer.constant && layer.blend !== 0);
        if (steadyDsp.length > 0) {
            insertTrackAdjustmentBusChain({
                offlineCtx,
                backend,
                track,
                strip,
                steadyDsp,
                busStripsById,
                trackStripsById,
                masterNode,
                sum,
            });
        }
    }
}

/** Build on the caller-owned backend so every failure remains inside its disposal boundary. */
/**
 * A volume/pan composition that moves across the render is sampled per slew
 * tick onto the strip's fader and panner — the moving composition's version of
 * the seed fold in the strip build. The tick grain is the live scheduler's.
 */
function scheduleMovingAdjustmentCurves({
    plan,
    compositionsByTrackId,
    trackStripsById,
    adjustmentLayers,
    allTrackIds,
    latency,
    scheduleGrainMs,
    sampleRate,
}: {
    plan: ReturnType<typeof resolveOfflineMixPlan>;
    compositionsByTrackId: ReadonlyMap<string, ReturnType<typeof resolveTrackAdjustmentComposition>>;
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>;
    adjustmentLayers: ReturnType<typeof readOfflineAdjustmentLayerSnapshot>;
    allTrackIds: readonly string[];
    latency: LatencyCompensationInput;
    scheduleGrainMs: number;
    sampleRate: number;
}): void {
    const { allRenderableTracks, renderContext, dynamicsWarmupFrameCount } = plan;
    const { durationSeconds, defaultTempo, changes, beatAtSecondsFromAnchor } = renderContext;
    const warmupDelaySeconds = dynamicsWarmupFrameCount / sampleRate;
    const tickSeconds = automationSlewTickSecondsForGrain(scheduleGrainMs);
    let projectSecondsToBeat: ((elapsedSeconds: number) => number) | undefined;
    if (beatAtSecondsFromAnchor) {
        projectSecondsToBeat = (elapsedSeconds) => beatAtSecondsFromAnchor(changes, 0, elapsedSeconds, defaultTempo);
    }
    for (const track of allRenderableTracks) {
        const strip = trackStripsById.get(track.id);
        const composition = compositionsByTrackId.get(track.id);
        if (!strip || !composition || composition.constant) {
            continue;
        }
        scheduleOfflineAdjustmentCurves({
            layers: adjustmentLayers,
            trackId: track.id,
            allTrackIds,
            composition,
            trackGainNode: strip.faderNode,
            trackPanNode: strip.panNode,
            trackPanLawGain: track.kind === 'master' ? undefined : strip.panLawGain,
            panLawDb: panLawState.panLawDb,
            baseGain: track.gain,
            basePan: track.pan,
            vcaMultiplier: 1,
            durationSeconds,
            regionStartBeat: 0,
            tickSeconds,
            projectSecondsToBeat,
            compensationDelaySec: getCompensationDelay(track.id, undefined, undefined, latency) + warmupDelaySeconds,
        });
    }
}

/**
 * One snapshot of the adjustment-layer stack for the whole render, and each
 * renderable track's composition over it: every strip seed and every scheduled
 * curve reads the same layers, however long the render takes.
 */
function resolveTrackCompositionsForRender(
    plan: ReturnType<typeof resolveOfflineMixPlan>,
    sampleRate: number
): {
    layers: ReturnType<typeof readOfflineAdjustmentLayerSnapshot>;
    allTrackIds: readonly string[];
    compositionsByTrackId: Map<string, ReturnType<typeof resolveTrackAdjustmentComposition>>;
} {
    const layers = readOfflineAdjustmentLayerSnapshot();
    const { allRenderableTracks, frameCount, renderContext } = plan;
    const { tracks, defaultTempo, changes, beatAtSecondsFromAnchor } = renderContext;
    const projectTrackIds = (tracks?.tracks ?? allRenderableTracks).map((track) => track.id);
    let spanEndBeat = 0;
    if (layers.length > 0) {
        spanEndBeat = projectMixdownRenderEndBeat({
            frameCount,
            sampleRate,
            defaultTempo,
            changes,
            beatAtSecondsFromAnchor,
        });
    }
    return {
        layers,
        allTrackIds: projectTrackIds,
        compositionsByTrackId: new Map(
            allRenderableTracks.map((track) => [
                track.id,
                resolveTrackAdjustmentComposition({
                    layers,
                    trackId: track.id,
                    allTrackIds: projectTrackIds,
                    spanStartBeat: 0,
                    spanEndBeat,
                }),
            ])
        ),
    };
}

function resolveStripSoloFields({
    track,
    soloGatedByTrackId,
    sendAudition,
}: {
    track: Track;
    soloGatedByTrackId: ReadonlyMap<string, boolean>;
    sendAudition: SendAuditionFeederPlan | undefined;
}) {
    let soloGated = soloGatedByTrackId.get(track.id) ?? false;
    if (sendAudition?.ungatedFeederTrackIds.has(track.id)) {
        soloGated = false;
    }
    const fields: {
        soloGated: boolean;
        directOutputMuted?: boolean;
        soloed?: boolean;
        soloSafe?: boolean;
    } = { soloGated };
    if (sendAudition?.directOutputMutedTrackIds.has(track.id)) {
        fields.directOutputMuted = true;
    }
    if (track.soloed) {
        fields.soloed = true;
    }
    if (track.kind === 'master' || track.soloSafe) {
        fields.soloSafe = true;
    }
    return fields;
}

function buildRenderableStripState({
    track,
    projectTracks,
    soloGatedByTrackId,
    sendAudition,
    vcaMultiplierByTrackId,
    composition,
}: {
    track: Track;
    projectTracks: readonly Track[];
    soloGatedByTrackId: ReadonlyMap<string, boolean>;
    sendAudition: SendAuditionFeederPlan | undefined;
    vcaMultiplierByTrackId: ReadonlyMap<string, number>;
    composition: ReturnType<typeof resolveTrackAdjustmentComposition> | undefined;
}) {
    const activeVca = findActiveVcaTrack(track.vcaGroupId, projectTracks);
    let vcaMultiplier = vcaMultiplierByTrackId.get(track.id) ?? 1;
    if (activeVca) {
        vcaMultiplier = 1;
    }
    let level = { gain: track.gain, pan: track.pan };
    if (composition) {
        level = composeOfflineStripLevel(level, composition);
    }
    const soloFields = resolveStripSoloFields({ track, soloGatedByTrackId, sendAudition });
    const state: {
        gain: number;
        pan: number;
        muted: boolean;
        soloGated: boolean;
        soloGateAuthoritative?: boolean;
        directOutputMuted?: boolean;
        vcaMultiplier: number;
        soloed?: boolean;
        soloSafe?: boolean;
        vcaId?: string | null;
    } = {
        gain: level.gain,
        pan: level.pan,
        muted: track.muted,
        soloGateAuthoritative: true,
        vcaMultiplier,
        ...soloFields,
    };
    if (activeVca) {
        state.vcaId = activeVca.id;
    }
    return state;
}

function buildRenderableStripCommand(input: {
    track: Track;
    projectTracks: readonly Track[];
    contributingTrackIds: ReadonlySet<string>;
    soloGatedByTrackId: ReadonlyMap<string, boolean>;
    sendAudition: SendAuditionFeederPlan | undefined;
    vcaMultiplierByTrackId: ReadonlyMap<string, number>;
    composition: ReturnType<typeof resolveTrackAdjustmentComposition> | undefined;
}): AudioGraphCommand {
    const { track, contributingTrackIds } = input;
    const common = {
        name: track.name,
        state: buildRenderableStripState(input),
        devices: track.devices,
        honorMuted: true,
        contributesAudio: contributingTrackIds.has(track.id),
    };
    if (track.kind === 'bus') {
        return { ...common, kind: 'create-bus-strip', busId: track.id };
    }
    if (track.kind === 'master') {
        return { ...common, kind: 'create-track-strip', trackId: track.id, bypassPanLaw: true };
    }
    return { ...common, kind: 'create-track-strip', trackId: track.id };
}

async function createRenderableStrips({
    plan,
    backend,
    compositionsByTrackId,
    trackStripsById,
    busStripsById,
    abortSignal,
}: {
    plan: ReturnType<typeof resolveOfflineMixPlan>;
    backend: WebAudioOfflineBackend;
    compositionsByTrackId: ReadonlyMap<string, ReturnType<typeof resolveTrackAdjustmentComposition>>;
    trackStripsById: Map<string, OfflineTrackStrip>;
    busStripsById: Map<string, OfflineBusStrip>;
    abortSignal?: AbortSignal;
}): Promise<void> {
    const { allRenderableTracks, contributingTrackIds, soloGatedByTrackId, sendAudition, vcaMultiplierByTrackId } =
        plan;
    const projectTracks = plan.renderContext.tracks?.tracks ?? [];
    const vcaCommands = buildActiveVcaTrackCommands(projectTracks, allRenderableTracks);
    if (vcaCommands.length > 0) {
        const vcaResult = await backend.apply({ schemaVersion: 1, commands: vcaCommands });
        assertBatchApplied(vcaResult, 'register VCA tracks');
    }
    for (const track of allRenderableTracks) {
        checkCancel(abortSignal);
        const command = buildRenderableStripCommand({
            track,
            projectTracks,
            contributingTrackIds,
            soloGatedByTrackId,
            sendAudition,
            vcaMultiplierByTrackId,
            composition: compositionsByTrackId.get(track.id),
        });
        const stripResult = await backend.apply({ schemaVersion: 1, commands: [command] });
        assertBatchApplied(stripResult, `build the strip for track "${track.name}"`);
        const strip = backend.getTrackStrip(track.id);
        if (!strip) {
            continue;
        }
        trackStripsById.set(track.id, strip);
        const busStrip = backend.getBusStrip(track.id);
        if (busStrip) {
            busStripsById.set(track.id, busStrip);
        }
    }
}

async function createDisabledSinkStrips({
    backend,
    disabledSinks,
    trackStripsById,
    busStripsById,
    abortSignal,
}: {
    backend: WebAudioOfflineBackend;
    disabledSinks: readonly Track[];
    trackStripsById: Map<string, OfflineTrackStrip>;
    busStripsById: Map<string, OfflineBusStrip>;
    abortSignal?: AbortSignal;
}): Promise<void> {
    for (const sink of disabledSinks) {
        checkCancel(abortSignal);
        const stripResult = await backend.apply({
            schemaVersion: 1,
            commands: [createDisabledSinkStripCommand(sink)],
        });
        assertBatchApplied(stripResult, `build the disabled sink strip for track "${sink.name}"`);
        const strip = backend.getTrackStrip(sink.id);
        if (!strip) {
            continue;
        }
        trackStripsById.set(sink.id, strip);
        if (sink.kind === 'bus') {
            const busStrip = backend.getBusStrip(sink.id);
            if (busStrip) {
                busStripsById.set(sink.id, busStrip);
            }
        }
    }
}

export async function buildOfflineWebAudioGraph(args: GraphInput) {
    const { input, plan, offlineCtx, backend, masterNode, onWarning, abortSignal } = args;
    const { allRenderableTracks } = plan;
    const sidechainRoutes = input.scheduling.latency.routes;
    const trackStripsById = new Map<string, OfflineTrackStrip>();
    const busStripsById = new Map<string, OfflineBusStrip>();
    // A live view of the backend's own map, not a copy: sidechain routing,
    // Toaster routing, clip scheduling and the runtime-failure sweep all read
    // exactly the set of devices `dispose()` will destroy, so the read model
    // and the teardown root cannot diverge.
    const deviceEntriesByTrack = backend.getDeviceEntriesByTrack();
    // Before any strip exists: both out-of-band devices build their worklet
    // node synchronously inside `createOfflineTrackStrip`, so a module
    // registered afterwards is registered too late and the device degrades
    // to its fallback. Shared with the stem path and the freeze path — the
    // three used to carry this ordering constraint in three copies, and the
    // freeze path carried neither prepare at all.
    await prepareOfflineContext({
        offlineCtx,
        tracks: allRenderableTracks,
        onWarning,
    });

    // One snapshot of the adjustment-layer stack for the whole render: every
    // strip seed and every scheduled curve below reads the same layers,
    // however long the render takes.
    const {
        layers: adjustmentLayers,
        allTrackIds,
        compositionsByTrackId,
    } = resolveTrackCompositionsForRender(plan, input.sampleRate);

    await createRenderableStrips({
        plan,
        backend,
        compositionsByTrackId,
        trackStripsById,
        busStripsById,
        abortSignal,
    });

    const projectTracks = plan.renderContext.tracks?.tracks ?? [];
    const disabledSinks = collectDisabledOutputSinks(allRenderableTracks, projectTracks);
    await createDisabledSinkStrips({
        backend,
        disabledSinks,
        trackStripsById,
        busStripsById,
        abortSignal,
    });

    connectOfflineToasterPadRoutes({
        tracks: projectTracks,
        trackStripsById,
        deviceEntriesByTrack,
    });
    connectOfflineSidechainRoutes({
        offlineCtx,
        connector: offlineDeterministicSum(offlineCtx),
        routes: sidechainRoutes,
        trackStripsById,
        deviceEntriesByTrack,
        // FX-5 — the export aligns the key off the same resolver the live
        // graph does, so a bounce ducks on the same phase as monitoring.
        keyDelaySecFor: (route) => getSidechainKeyDelay(route, input.scheduling.latency),
    });

    const sendAutomationParamsByTrack = await routeOfflineStrips(args, trackStripsById, busStripsById, disabledSinks);

    insertAdjustmentBusChains({
        offlineCtx,
        plan,
        backend,
        compositionsByTrackId,
        trackStripsById,
        busStripsById,
        masterNode,
        onWarning,
    });

    scheduleMovingAdjustmentCurves({
        plan,
        compositionsByTrackId,
        trackStripsById,
        adjustmentLayers,
        allTrackIds,
        latency: input.scheduling.latency,
        scheduleGrainMs: input.scheduling.scheduleGrainMs,
        sampleRate: offlineCtx.sampleRate,
    });

    return { trackStripsById, sendAutomationParamsByTrack, deviceEntriesByTrack };
}
