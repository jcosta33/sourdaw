import { getVcaGroupsState, trackStore, type Track } from '#/modules/Arrangement/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { automationSlewTickSecondsForGrain } from '#/utils/automationSlew';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

import { clampRenderFrameCount } from '../../repositories/clampRenderFrameCount';
import { connectOfflineSidechainRoutes } from '../../repositories/offlineRouting/connectOfflineSidechainRoutes';
import { makeOfflineFrameScheduler } from '../../repositories/offlineScheduler/makeOfflineFrameScheduler';
import { type DeviceNodeEntry } from '../buildDeviceChain';
import { getAudioContext } from '../engineAccess/getAudioContext';
import { getCompensationDelay } from '../latencyCompensation/compensation/getCompensationDelay';
import { getSidechainKeyDelay } from '../latencyCompensation/compensation/getSidechainKeyDelay';

import { type captureOfflineSubgraphInput, type OfflineSubgraphSource } from './captureOfflineSubgraphInput';
import { captureSubgraphRenderInput } from './captureSubgraphRenderInput';
import { collectDeviceRuntimeFailures } from './collectDeviceRuntimeFailures';
import { collectWiredSidechainDetectorRoutes } from './collectWiredSidechainDetectorRoutes';
import { composeOfflineStripLevel } from './composeOfflineStripLevel';
import { connectOfflineToasterPadRoutes } from './connectOfflineToasterPadRoutes';
import { MIN_RENDER_TIMEOUT_MS, RENDER_TIMEOUT_MULTIPLIER } from './constants';
import { createOfflineAdjustmentBusChain, type OfflineAdjustmentBus } from './createOfflineAdjustmentBusChain';
import { createOfflineTrackStrip } from './createOfflineTrackStrip';
import { createScheduleTally } from './createScheduleTally';
import { cropHistoryFromRenderedBuffer } from './cropHistoryFromRenderedBuffer';
import { destroyOfflineDeviceStrategies } from './destroyOfflineDeviceStrategies';
import { resolveTrackAdjustmentComposition } from './offlineAdjustmentLayers';
import { planSubgraphPrintedLatency } from './planSubgraphPrintedLatency';
import { prepareOfflineContext } from './prepareOfflineContext';
import { projectStripTrack, type TargetMixerDisposition } from './projectStripTrack';
import { readOfflineAdjustmentLayerSnapshot } from './readOfflineAdjustmentLayerSnapshot';
import { renderInSegments } from './renderInSegments';
import { resolveContributorVcaMultiplier } from './resolveContributorVcaMultiplier';
import { resolveHistoryAwareRenderContext } from './resolveHistoryAwareRenderContext';
import { resolveMuteHonoringTrackIds } from './resolveMuteHonoringTrackIds';
import { resolvePrintReachability } from './resolvePrintReachability';
import { scheduleOfflineAdjustmentCurves } from './scheduleOfflineAdjustmentCurves';
import { schedulePendingSuspends } from './schedulePendingSuspends';
import { scheduleTrackClips } from './scheduleTrackClips';
import { type OfflineScheduleTally, type OfflineTrackStrip, type PendingWorkletEvent } from './types';
import { wireAdjustmentBusChain } from './wireAdjustmentBusChain';
import { yieldToMain } from './yieldToMain';

/** Stand-in note tables for a render started before the MIDI store is hydrated. */
const EMPTY_MIDI_STATE = {
    probabilitySeed: 0,
    notesByClipId: {},
    ccByClipId: {},
    pitchBendByClipId: {},
} as const;

type CapturedAdjustmentLayers = Pick<NonNullable<ReturnType<typeof captureOfflineSubgraphInput>>, 'adjustmentLayers'>;

function readAdjustmentLayers(captured: CapturedAdjustmentLayers | null) {
    return captured?.adjustmentLayers ?? readOfflineAdjustmentLayerSnapshot();
}

function audioRenderTracksFor(
    renderTracks: readonly Track[],
    targetTrackId: string,
    midiOnlyTrackIds: readonly string[] | undefined
): readonly Track[] {
    const midiOnlyIds = new Set(midiOnlyTrackIds ?? []);
    return renderTracks.filter((track) => track.id === targetTrackId || !midiOnlyIds.has(track.id));
}

type RenderTrackSubgraphOfflineInput = {
    /** Track whose strip output is captured into the returned buffer. */
    targetTrackId: string;
    /**
     * Target track plus its upstream routing subgraph, in project order. The
     * caller owns subgraph selection (Arrangement's routing rules); this use
     * case only renders what it is handed.
     */
    renderTracks: readonly Track[];
    /**
     * Tracks besides the target whose strip output mixes into the print — the
     * send-return buses a bounce includes so the wet path it prints reaches the
     * destination. A return's own `outputId` lies outside the subgraph, so
     * without this its processed output routes nowhere. The caller owns the
     * selection; this use case only wires what it is handed.
     */
    printTrackIds?: readonly string[];
    /** Upstream sources present only to route MIDI into a rendered instrument, not as audio paths. */
    midiOnlyTrackIds?: readonly string[];
    startBeat: number;
    endBeat: number;
    /** Seconds appended after the region so reverb/delay tails ring out. */
    tailSeconds?: number;
    /** False keeps only the instrument devices on the target track. */
    includeInserts?: boolean;
    /** False renders the target at neutral fader/pan and skips its automation. */
    includeAutomation?: boolean;
    /** False drops the target track's bus sends from the render graph. */
    includeSends?: boolean;
    /**
     * Whether the target track's own fader and panner belong in the print.
     *
     * Defaults to `'bake'`, which is right for every caller whose output is
     * finished audio. Freeze passes `'keepLive'`: its buffer is replayed through
     * that very strip, so baking those values applies them twice. See
     * `projectStripTrack` for the rule.
     */
    targetMixer?: TargetMixerDisposition;
    /**
     * Whether the target's own VCA group master is baked into the print.
     *
     * Defaults to `false`, matching freeze and bounce: the target's strip stays
     * live after the render and keeps applying that group itself. A caller
     * whose buffer is never replayed through a live strip — a measurement —
     * sets this `true` so the group is not silently dropped from what it
     * reports. See `resolveContributorVcaMultiplier` for the full rule.
     */
    includeTargetVca?: boolean;
    /**
     * Renders the delay the print carries (compensation plus the devices it prints) as extra frames and
     * crops it from the head, so the buffer keeps its length. Off keeps it at the head, as freeze replays it.
     */
    cropPrintedLatency?: boolean;
    /**
     * Keeps the delay the print carries at the head and renders that many frames past the end, so the
     * content it pushes late is printed whole. The tally reports the figure (`printedLatencySeconds`).
     * Ignored when `cropPrintedLatency` is set.
     */
    extendByPrintedLatency?: boolean;
    onProgress?: (fraction: number) => void;
    onWarning?: (message: string) => void;
    /**
     * Reports what the scheduler actually put into the graph, once scheduling
     * is complete and before the render runs. Every track of the subgraph feeds
     * one tally: they all sum into the target's output, so the target being
     * silent while *anything* upstream was scheduled is the interesting case.
     */
    onScheduled?: (tally: OfflineScheduleTally) => void;
    abortSignal?: AbortSignal;
    /**
     * The document to render in place of the live project — an isolated
     * command preview, for one. Every project read this render makes then
     * comes from it, all taken before the render first yields; `renderTracks`
     * must be that document's tracks. With a session source too, the document
     * is the live session's own (a freeze), and the render reads nothing live
     * once it yields. Absent, the render reads the live project exactly as it
     * always has.
     */
    source?: OfflineSubgraphSource;
};

/**
 * Render one track (plus everything routed into it) offline through the *real*
 * device graph — the same strip topology, instrument nodes and note scheduling
 * the live engine uses, in an `OfflineAudioContext`.
 *
 * This is the single offline render for freeze and bounce. Before MD-4 those
 * paths owned a parallel renderer that synthesised every MIDI instrument as a
 * fixed triangle oscillator, so frozen buffers and bounced clips — which are
 * deliverable audio, not previews — carried a caricature of the track instead
 * of its instrument.
 */
export async function renderTrackSubgraphOffline({
    targetTrackId,
    renderTracks,
    printTrackIds = [],
    midiOnlyTrackIds,
    startBeat,
    endBeat,
    tailSeconds = 0,
    includeInserts = true,
    includeAutomation = true,
    includeSends = true,
    targetMixer = 'bake',
    includeTargetVca = false,
    cropPrintedLatency,
    extendByPrintedLatency,
    onProgress,
    onWarning,
    onScheduled,
    abortSignal,
    source,
}: RenderTrackSubgraphOfflineInput): Promise<AudioBuffer | null> {
    const durationBeats = endBeat - startBeat;
    if (!Number.isFinite(durationBeats) || durationBeats <= 0) {
        return null;
    }

    const sampleRate = getAudioContext().sampleRate;
    const audioRenderTracks = audioRenderTracksFor(renderTracks, targetTrackId, midiOnlyTrackIds);
    const { renderContext, historySeconds, historyFrameCount, outputFrameCount } = resolveHistoryAwareRenderContext(
        { durationBeats, startBeat, tailSeconds, sampleRate },
        source?.project
    );
    const { captured, latency } = await captureSubgraphRenderInput({
        source,
        renderTracks: audioRenderTracks,
        sampleRate,
    });
    const {
        midi,
        defaultTempo,
        changes,
        durationSeconds: baseDurationSeconds,
        startBeat: renderStartBeat,
        ...projections
    } = renderContext;
    const {
        projectMidiEvents,
        projectPpqEndpoints,
        beatAtSecondsFromAnchor,
        selectMidiEventProbability,
        projectChordPitch,
        resolveTempoAtBeat,
    } = projections;
    if (
        !projectMidiEvents ||
        !projectPpqEndpoints ||
        !selectMidiEventProbability ||
        !projectChordPitch ||
        !resolveTempoAtBeat
    ) {
        throw new Error('Offline musical projection is not configured');
    }

    // Shared with the mixdown and the stem path so an over-long freeze is
    // *reported* rather than silently producing a short buffer.
    const baseFrameCount = clampRenderFrameCount({ durationSeconds: baseDurationSeconds, sampleRate, onWarning });
    if (baseFrameCount <= 0) {
        return null;
    }
    const shiftFrames = planSubgraphPrintedLatency({
        printsLatency: cropPrintedLatency === true || extendByPrintedLatency === true,
        targetTrackId,
        renderTracks: audioRenderTracks,
        includeInserts,
        latency,
        sampleRate,
        baseFrameCount,
        onWarning,
    });
    const durationSeconds = baseDurationSeconds + shiftFrames / sampleRate;
    const offlineCtx = new OfflineAudioContext(2, baseFrameCount + shiftFrames, sampleRate);
    // The frame scheduler for this context. One instance per
    // `OfflineAudioContext` comes back from the factory, so this path's Faust
    // devices share it rather than racing a second suspend for the same frame.
    const scheduleFrame = makeOfflineFrameScheduler(offlineCtx);

    const sidechainRoutes = latency.routes;

    // Before any strip exists. Both out-of-band devices build their worklet node
    // synchronously inside `createOfflineTrackStrip`, so a module registered
    // afterwards is registered too late and the device degrades silently.
    const renderTrackIds = new Set(audioRenderTracks.map((track) => track.id));
    const wiredDetectorRoutes = collectWiredSidechainDetectorRoutes({
        tracks: audioRenderTracks,
        routes: sidechainRoutes,
    });
    /** Tracks whose only role here is feeding a keyed device's detector. */
    const sidechainKeySourceIds = resolveMuteHonoringTrackIds(wiredDetectorRoutes);

    // Which strips this render's print can actually carry, from the routing
    // graph rather than from each strip's own mute alone (#4376). A content
    // contributor routed into a muted key source is silent here even though its
    // own mute is not the one that silenced it — the same answer the mixdown
    // reaches from the same computation.
    const printedTrackIds = new Set([targetTrackId, ...printTrackIds]);
    const contributingTrackIds = resolvePrintReachability({
        tracks: audioRenderTracks,
        honorMuted: (trackId) => sidechainKeySourceIds.has(trackId),
        sendsRendered: (trackId) => (trackId === targetTrackId ? includeSends : true),
        detectorRoutes: wiredDetectorRoutes,
        resolveOutputRoute: (track) => {
            if (printedTrackIds.has(track.id)) {
                return { kind: 'prints' };
            }
            if (renderTrackIds.has(track.outputId)) {
                return { kind: 'strip', trackId: track.outputId };
            }
            return { kind: 'outside-render' };
        },
    });

    await prepareOfflineContext({
        offlineCtx,
        tracks: audioRenderTracks,
        onWarning,
    });

    // Snapshot once: every strip and every gain lane in this render must see the
    // same group levels, however long the render takes.
    const vcaGroups = captured?.vcaGroups ?? getVcaGroupsState();

    // One snapshot of the adjustment-layer stack, and each track's composition
    // over the exact span this render covers. A freeze with `keepLive` mixer
    // disposition is the exception below: its buffer replays through the live
    // strip, which keeps applying the layers itself, so baking them would
    // apply them twice — the same rule `projectStripTrack` applies to the
    // fader and panner those layers compose onto.
    const adjustmentLayers = readAdjustmentLayers(captured);
    // An implicit layer position resolves against the full ordered project
    // track list — live `resolveAffectedTrackIds` and the mixdown composition
    // slice that list, not this render's subgraph subset, whose index space
    // any folder or disabled track ahead of the stack shifts. A document
    // source renders that document alone, so the live store is read only
    // without one; the subgraph subset stays the last-resort stand-in.
    let projectTracks: readonly Track[];
    if (source !== undefined) {
        projectTracks = source.project.tracks?.tracks ?? renderTracks;
    } else {
        projectTracks = trackStore.value?.tracks ?? renderTracks;
    }
    const allTrackIds = projectTracks.map((track) => track.id);
    const compositionsByTrackId = new Map(
        audioRenderTracks.map((track) => [
            track.id,
            resolveTrackAdjustmentComposition({
                layers: adjustmentLayers,
                trackId: track.id,
                allTrackIds,
                spanStartBeat: renderStartBeat,
                spanEndBeat: endBeat,
            }),
        ])
    );
    const trackReceivesAdjustmentLayers = (trackId: string): boolean =>
        !(trackId === targetTrackId && targetMixer === 'keepLive');
    const adjustmentBusesByTrackId = new Map<string, OfflineAdjustmentBus[]>();
    let warnedMovingDsp = false;
    for (const track of audioRenderTracks) {
        const composition = compositionsByTrackId.get(track.id);
        if (!composition || composition.dsp.length === 0 || !trackReceivesAdjustmentLayers(track.id)) {
            continue;
        }
        // A moving blend would need per-block crossfade writes through the
        // live bus node's slewed API; until that exists, a steady layer is
        // rendered and a moving one is skipped — loudly, never silently.
        const steadyDsp = composition.dsp.filter((layer) => layer.constant);
        if (steadyDsp.length !== composition.dsp.length) {
            if (!warnedMovingDsp) {
                warnedMovingDsp = true;
                onWarning?.(
                    'A DSP adjustment layer that fades across this bounce is skipped; only steady layers render offline.'
                );
            }
        }
        if (steadyDsp.length === 0) {
            continue;
        }
        adjustmentBusesByTrackId.set(
            track.id,
            createOfflineAdjustmentBusChain({ context: offlineCtx, layers: steadyDsp })
        );
    }

    const trackStripsById = new Map<string, OfflineTrackStrip>();
    const deviceEntriesByTrack = new Map<string, DeviceNodeEntry[]>();
    // Everything from the first strip on is inside the teardown's scope. Every
    // metered native device takes a telemetry slot at construction and only
    // `destroy()` gives it back, so a render that times out, faults or is
    // cancelled has to release exactly what a successful one does — hence a
    // `finally` rather than a line after the returned buffer.
    try {
        for (const track of audioRenderTracks) {
            const honorMuted = sidechainKeySourceIds.has(track.id);
            const projected = projectStripTrack({
                track,
                isTarget: track.id === targetTrackId,
                includeInserts,
                includeAutomation,
                targetMixer,
            });
            // The adjustment-layer composition folds into the same seed the
            // VCA multiplier folds into — multiply, then let the strip clamp —
            // which is live's composed fader write.
            const composition = compositionsByTrackId.get(track.id);
            let level = { gain: projected.gain, pan: projected.pan };
            if (composition && trackReceivesAdjustmentLayers(track.id)) {
                level = composeOfflineStripLevel({ gain: projected.gain, pan: projected.pan }, composition);
            }
            const strip = await createOfflineTrackStrip(
                offlineCtx,
                { ...projected, gain: level.gain, pan: level.pan },
                // Freeze and bounce produce deliverable audio, not a monitoring
                // snapshot — the same reason exportStems opts out. Baking mute in
                // would hand back a zeroed buffer, and bounce-to-new-track then
                // shows that silent waveform on an unmuted track. The renderer this
                // replaced never consulted `muted` at all.
                //
                // The one exception is the sidechain-key role. Live taps the key
                // after `TrackNode.setMute` has zeroed `postFaderGain` (the
                // analyser hangs off the panner), so a muted key feeds the
                // detector silence and its compression disappears. Force-unmuting
                // the key's strip here prints compression the monitored sound does
                // not have. Target and content contributors keep the force-unmute
                // above; only a track whose detector feed this render wires gets
                // its own mute honored.
                //
                // The VCA multiplier is per-track and asymmetric here; see
                // `resolveContributorVcaMultiplier` for why the target is the one
                // track that does not get it.
                {
                    honorMuted,
                    vcaMultiplier: resolveContributorVcaMultiplier({
                        track,
                        isTarget: track.id === targetTrackId,
                        groups: vcaGroups,
                        includeTargetVca,
                    }),
                    contributesAudio: contributingTrackIds.has(track.id),
                    onWarning,
                    instruments: captured?.instruments,
                    loadedExternalInstanceIds: captured?.loadedExternalInstanceIds,
                    deviceLatencyMs: latency.deviceLatencyMs,
                    cancellationSignal: abortSignal,
                }
            ).catch((error: unknown) => {
                if (abortSignal?.aborted) {
                    throw new Error('Render aborted');
                }
                throw error;
            });
            trackStripsById.set(track.id, strip);
            deviceEntriesByTrack.set(track.id, strip.deviceEntries);
        }

        connectOfflineToasterPadRoutes({ tracks: audioRenderTracks, trackStripsById, deviceEntriesByTrack });

        connectOfflineSidechainRoutes({
            offlineCtx,
            connector: offlineDeterministicSum(offlineCtx),
            routes: sidechainRoutes,
            trackStripsById,
            deviceEntriesByTrack,
            keyDelaySecFor: (route) => getSidechainKeyDelay(route, latency),
        });

        for (const track of audioRenderTracks) {
            const strip = trackStripsById.get(track.id);
            if (!strip) {
                continue;
            }

            // The destination — the print or next strip downstream — with the track's DSP adjustment buses in between.
            let destination: AudioNode | null = trackStripsById.get(track.outputId)?.inputNode ?? null;
            if (track.id === targetTrackId || printTrackIds.includes(track.id)) {
                destination = offlineCtx.destination;
            }
            if (destination) {
                const buses = adjustmentBusesByTrackId.get(track.id);
                if (buses) {
                    wireAdjustmentBusChain(strip.outputNode, buses, destination, offlineCtx);
                } else {
                    offlineDeterministicSum(offlineCtx).connect(strip.outputNode, destination);
                }
            }

            const sendsRendered = track.id === targetTrackId ? includeSends : true;
            if (!sendsRendered) {
                continue;
            }
            for (const send of track.sends) {
                const busStrip = trackStripsById.get(send.busId);
                if (!busStrip) {
                    continue;
                }
                const sendGain = offlineCtx.createGain();
                sendGain.gain.value = Math.max(0, Math.min(1, send.level));
                const tapNode = send.preFader ? strip.preFaderTap : strip.outputNode;
                tapNode.connect(sendGain);
                offlineDeterministicSum(offlineCtx).connect(sendGain, busStrip.inputNode);
            }
        }

        // A volume/pan composition that moves across the span is sampled per
        // slew tick onto the strip's fader and panner — the moving
        // composition's version of the seed fold in the strip build above.
        const adjustmentTickSeconds = automationSlewTickSecondsForGrain(
            captured?.scheduling.scheduleGrainMs ??
                transportStore.value?.scheduleGrainMs ??
                defaultTransportState.scheduleGrainMs
        );
        let projectSecondsToBeat: ((elapsedSeconds: number) => number) | undefined;
        if (beatAtSecondsFromAnchor) {
            // History warmup starts before the requested crop. Sample layers
            // on that same render clock as clips and modulation.
            projectSecondsToBeat = (elapsedSeconds) =>
                beatAtSecondsFromAnchor(changes, renderStartBeat, elapsedSeconds, defaultTempo);
        }
        for (const track of audioRenderTracks) {
            const strip = trackStripsById.get(track.id);
            const composition = compositionsByTrackId.get(track.id);
            if (!strip || !composition || composition.constant || !trackReceivesAdjustmentLayers(track.id)) {
                continue;
            }
            scheduleOfflineAdjustmentCurves({
                layers: adjustmentLayers,
                trackId: track.id,
                allTrackIds,
                composition,
                trackGainNode: strip.faderNode,
                trackPanNode: strip.panNode,
                baseGain: track.gain,
                basePan: track.pan,
                vcaMultiplier: resolveContributorVcaMultiplier({
                    track,
                    isTarget: track.id === targetTrackId,
                    groups: vcaGroups,
                    includeTargetVca,
                }),
                durationSeconds,
                regionStartBeat: renderStartBeat,
                tickSeconds: adjustmentTickSeconds,
                projectSecondsToBeat,
                compensationDelaySec: getCompensationDelay(track.id, undefined, undefined, latency),
            });
        }

        // An audio-only freeze can run before any MIDI has been loaded; the
        // scheduler only reads note tables, so an empty one is the honest input.
        const midiState = midi ?? EMPTY_MIDI_STATE;
        const pendingWorkletEvents: PendingWorkletEvent[] = [];
        const tally = createScheduleTally(latency, shiftFrames / sampleRate);
        for (const track of audioRenderTracks) {
            const strip = trackStripsById.get(track.id);
            if (!strip) {
                continue;
            }

            await scheduleTrackClips({
                captured: captured?.scheduling,
                latency,
                offlineCtx,
                track,
                midi: midiState,
                trackInputNode: strip.inputNode,
                trackGainNode: strip.faderNode,
                trackPreFaderTap: strip.preFaderTap,
                trackPanNode: strip.panNode,
                destination: offlineCtx.destination,
                durationSeconds,
                defaultTempo,
                changes,
                projections: {
                    projectMidiEvents,
                    projectPpqEndpoints,
                    beatAtSecondsFromAnchor,
                    resolveTempoAtBeat,
                    processYeastMidi: projections.processYeastMidi,
                    selectMidiEventProbability,
                    projectChordPitch,
                    evaluateAutomationValue: projections.evaluateAutomationValue,
                    resolveArticulationId: projections.resolveArticulationId,
                    projectClipControllers: projections.projectClipControllers,
                    projectChannelBend: projections.projectChannelBend,
                },
                onWarning,
                pendingWorkletEvents,
                allTracks: renderTracks,
                deviceEntriesByTrack,
                honorMuted: false,
                regionStartBeat: 0,
                scheduleFrame,
                tallyStartSeconds: historySeconds,
                includeAutomation: track.id === targetTrackId ? includeAutomation : true,
                // Same rule as the strip seed: a `gain` or `pan` lane drives the very
                // nodes the frozen buffer is replayed through, and live
                // `applyAutomation` keeps driving them after the freeze, so baking
                // those lanes doubles them exactly as the static values were.
                // Device lanes are untouched — the chain is bypassed at replay, so
                // their moves exist only if they are in the samples.
                includeMixerAutomation: !(track.id === targetTrackId && targetMixer === 'keepLive'),
                // Same rule the strip was seeded with, so a gain lane on an upstream
                // contributor rides its group instead of nullifying it.
                vcaMultiplier: resolveContributorVcaMultiplier({
                    track,
                    isTarget: track.id === targetTrackId,
                    groups: vcaGroups,
                    includeTargetVca,
                }),
                tally,
                abortSignal,
            });
        }

        onScheduled?.(tally);

        schedulePendingSuspends(offlineCtx, pendingWorkletEvents, durationSeconds);

        await yieldToMain();

        if (abortSignal?.aborted) {
            throw new Error('Render aborted');
        }

        // The same segmented kernel the mixdown and stem exports use, rather than a
        // second copy of it. Two things this path did not have before: a wall-clock
        // backstop, so a wedged freeze can no longer hang indefinitely, and teardown
        // of the context it abandons.
        //
        // The stop signal is this render's own `AbortSignal`, deliberately not the
        // global export cancel flag — cancelling an export must not kill a freeze.
        const renderTimeoutMs = Math.max(MIN_RENDER_TIMEOUT_MS, durationSeconds * RENDER_TIMEOUT_MULTIPLIER * 1000);
        const buffer = await renderInSegments({
            offlineCtx,
            durationSeconds,
            timeoutMs: renderTimeoutMs,
            ...collectDeviceRuntimeFailures(deviceEntriesByTrack),
            onRenderProgress: onProgress,
            cancelSource: {
                isCancelled: () => abortSignal?.aborted ?? false,
                createCancelError: () => new Error('Render aborted'),
            },
        });

        onProgress?.(1);
        return cropHistoryFromRenderedBuffer({
            buffer,
            historyFrameCount: cropPrintedLatency === true ? historyFrameCount + shiftFrames : historyFrameCount,
            outputFrameCount: cropPrintedLatency === true ? outputFrameCount : outputFrameCount + shiftFrames,
        });
    } finally {
        destroyOfflineDeviceStrategies(deviceEntriesByTrack);
    }
}
