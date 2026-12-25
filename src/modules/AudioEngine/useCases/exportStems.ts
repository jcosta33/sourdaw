import {
    deriveVcaMultiplier,
    shouldCreateLiveTrackStrip,
    type getTrackEligibility,
} from '#/modules/Arrangement/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

import { createExportError } from '../errors/ExportError';
import { isFaustDeviceExportError } from '../errors/FaustDeviceExportError';
import { isOfflineCompensatedDeviceDroppedError } from '../errors/OfflineCompensatedDeviceDroppedError';
import { isOfflineDeviceLatencyMismatchError } from '../errors/OfflineDeviceLatencyMismatchError';
import { isOfflineGrinderSetupError } from '../errors/OfflineGrinderSetupError';
import { clampRenderFrameCount, MAX_OFFLINE_FRAMES } from '../repositories/clampRenderFrameCount';
import { connectOfflineSidechainRoutes } from '../repositories/offlineRouting/connectOfflineSidechainRoutes';
import { makeOfflineFrameScheduler } from '../repositories/offlineScheduler/makeOfflineFrameScheduler';

import { type DeviceNodeEntry } from './buildDeviceChain';
import { acceptsSidechainInput } from './deviceCapabilities/acceptsSidechainInput';
import { hasPadOutputHost } from './deviceCapabilities/hasPadOutputHost';
import { hostsPadOutputs } from './deviceCapabilities/hostsPadOutputs';
import { getSidechainKeyDelay } from './latencyCompensation/compensation/getSidechainKeyDelay';
import { acquireRenderLock } from './offlineRender/acquireRenderLock';
import { acquireRenderLockFromAgentRender } from './offlineRender/acquireRenderLockFromAgentRender';
import { beginExportCancellationScope } from './offlineRender/beginExportCancellationScope';
import { canPreemptAgentRender } from './offlineRender/canPreemptAgentRender';
import { captureLiveLatencyInput } from './offlineRender/captureLiveLatencyInput';
import { checkCancel } from './offlineRender/checkCancel';
import { collectDeviceRuntimeFailures } from './offlineRender/collectDeviceRuntimeFailures';
import { connectOfflinePadOutputs } from './offlineRender/connectOfflinePadOutputs';
import { connectOfflineToasterPadRoutes } from './offlineRender/connectOfflineToasterPadRoutes';
import { MIN_RENDER_TIMEOUT_MS, RENDER_TIMEOUT_MULTIPLIER } from './offlineRender/constants';
import { createOfflineTrackStrip } from './offlineRender/createOfflineTrackStrip';
import { createRenderCancelSource } from './offlineRender/createRenderCancelSource';
import { cropHistoryFromRenderedBuffer } from './offlineRender/cropHistoryFromRenderedBuffer';
import { destroyOfflineDeviceStrategies } from './offlineRender/destroyOfflineDeviceStrategies';
import { endExportCancellationScope } from './offlineRender/endExportCancellationScope';
import { isCancelRequested } from './offlineRender/isCancelRequested';
import { planPrintedLatencyFrames } from './offlineRender/planPrintedLatencyFrames';
import { prepareOfflineContext } from './offlineRender/prepareOfflineContext';
import { refuseUnsupportedClapAuxReturn } from './offlineRender/refuseUnsupportedClapAuxReturn';
import { renderInSegments } from './offlineRender/renderInSegments';
import { resolveDynamicsWarmupFrameCount } from './offlineRender/resolveDynamicsWarmupFrameCount';
import { resolveHistoryAwareRenderContext } from './offlineRender/resolveHistoryAwareRenderContext';
import { resolveOfflineDeviceLatency } from './offlineRender/resolveOfflineDeviceLatency';
import { scheduleDynamicsWarmupAttackRelease } from './offlineRender/scheduleDynamicsWarmupAttackRelease';
import { scheduleDynamicsWarmupRestore } from './offlineRender/scheduleDynamicsWarmupRestore';
import { scheduleOfflineTracksVcaAutomation } from './offlineRender/scheduleOfflineTracksVcaAutomation';
import { schedulePendingSuspends } from './offlineRender/schedulePendingSuspends';
import { scheduleTrackClips } from './offlineRender/scheduleTrackClips';
import { type OfflineRenderOptions, type OfflineTrackStrip, type PendingWorkletEvent } from './offlineRender/types';
import { yieldToMain } from './offlineRender/yieldToMain';
import { resolveToasterPadBinding } from './resolveToasterPadBinding';

type ExportStemsFn = {
    (durationBeats: number, sampleRate?: number): Promise<Map<string, AudioBuffer>>;
    (opts: OfflineRenderOptions): Promise<Map<string, AudioBuffer>>;
};

/**
 * FX-9 — which sidechain keys a single stem has to reproduce, and which extra
 * tracks must exist in that stem's context to drive them.
 *
 * A sidechain compressor is an insert on the stem's *own* track, so its gain
 * reduction is part of that track's processed output — not a property of the
 * mix around it. Rendering the insert without its key left the stem carrying a
 * compressor that never compressed, so the stems could not be summed back into
 * the mixdown they came from. Each stem gets its own `OfflineAudioContext`
 * containing only that track, so the key source has to be rebuilt inside it.
 *
 * The key source is an auxiliary, never a second voice: the caller builds a
 * strip for it and wires it to the detector, but never to the destination.
 */
type StemSidechainRoute = {
    sourceTrackId: string;
    targetTrackId: string;
    targetDeviceId: string;
};

type StemSidechainTrack = {
    id: string;
    disabled: boolean;
    // Same eligibility kind `shouldCreateOfflineStrip` takes, so the key source
    // is filtered by the one strip-eligibility rule rather than a parallel one.
    kind: Parameters<typeof getTrackEligibility>[0];
    devices: readonly { id: string; type: string; bypassed: boolean }[];
};

type PlanStemSidechainInput<TTrack extends StemSidechainTrack> = {
    routes: readonly StemSidechainRoute[];
    /** The tracks this stem already renders — its own track plus grouped pads. */
    stemTrackIds: ReadonlySet<string>;
    allTracks: readonly TTrack[];
};

type PlanStemSidechainOutput<TTrack extends StemSidechainTrack> = {
    routes: StemSidechainRoute[];
    keySourceTracks: TTrack[];
};

/** A device that refuses to render fails the whole stem set, not just its stem. */
function isDeviceRefusal(error: unknown): boolean {
    return (
        isFaustDeviceExportError(error) ||
        isOfflineGrinderSetupError(error) ||
        isOfflineDeviceLatencyMismatchError(error) ||
        isOfflineCompensatedDeviceDroppedError(error)
    );
}

function restoreDynamicsWarmup(
    warmupDelaySeconds: number,
    deviceEntriesByTrack: ReadonlyMap<string, DeviceNodeEntry[]>
): void {
    if (warmupDelaySeconds > 0) {
        scheduleDynamicsWarmupRestore(deviceEntriesByTrack, warmupDelaySeconds);
    }
}

function primeDynamicsWarmup(
    warmupDelaySeconds: number,
    deviceEntriesByTrack: ReadonlyMap<string, DeviceNodeEntry[]>
): void {
    if (warmupDelaySeconds > 0) {
        scheduleDynamicsWarmupAttackRelease(deviceEntriesByTrack);
    }
}

function planStemSidechain<TTrack extends StemSidechainTrack>({
    routes,
    stemTrackIds,
    allTracks,
}: PlanStemSidechainInput<TTrack>): PlanStemSidechainOutput<TTrack> {
    const stemRoutes: StemSidechainRoute[] = [];
    const keySourceTracks: TTrack[] = [];
    // Tracks whose keyed compressors are already planned: the stem's own tracks
    // and every key source taken in so far. It also ends a keying cycle.
    const plannedTrackIds = new Set(stemTrackIds);
    const pendingTrackIds = [...stemTrackIds];

    // A key source is rendered through its own inserts, so a compressor on it is
    // keyed too — the live graph and the mixdown duck it before it ducks anything
    // else. The key set is therefore closed over the routes, as
    // `getUpstreamSubgraph` closes the freeze set.
    for (let index = 0; index < pendingTrackIds.length; index++) {
        const targetTrackId = pendingTrackIds[index];
        for (const route of routes) {
            if (route.targetTrackId !== targetTrackId) {
                continue;
            }
            const targetTrack = allTracks.find((candidate) => candidate.id === route.targetTrackId);
            const targetDevice = targetTrack?.devices.find(
                (device) => device.id === route.targetDeviceId && !device.bypassed
            );
            if (!targetDevice || !acceptsSidechainInput(targetDevice.type)) {
                continue;
            }
            const sourceTrack = allTracks.find((candidate) => candidate.id === route.sourceTrackId);
            // A key whose source left the project (or cannot own a strip) is dropped
            // rather than rendered silent, matching the mixdown's route filter.
            if (!sourceTrack || sourceTrack.disabled || !shouldCreateLiveTrackStrip(sourceTrack, hostsPadOutputs)) {
                continue;
            }

            stemRoutes.push(route);
            // A track can key a compressor on itself, or sit in a cycle; it is
            // already planned, so it needs no second strip.
            if (!plannedTrackIds.has(sourceTrack.id)) {
                plannedTrackIds.add(sourceTrack.id);
                pendingTrackIds.push(sourceTrack.id);
                keySourceTracks.push(sourceTrack);
            }
        }
    }

    return { routes: stemRoutes, keySourceTracks };
}

export const exportStems: ExportStemsFn = async function exportStems(
    optsOrBeats: OfflineRenderOptions | number,
    maybeSampleRate?: number
): Promise<Map<string, AudioBuffer>> {
    // A stem export is always a musician's: it stops an agent render holding the lock and waits
    // for it to release (#4768, #5036).
    const releaseLock = canPreemptAgentRender()
        ? await acquireRenderLockFromAgentRender()
        : acquireRenderLock('musician-export');

    try {
        // The scope's signal is this stem set's cancellation handle (#4440):
        // threaded into every strip so instrument setup aborts at Cancel.
        const cancellationSignal = beginExportCancellationScope();

        const durationBeats = typeof optsOrBeats === 'number' ? optsOrBeats : optsOrBeats.durationBeats;
        const sampleRate =
            typeof optsOrBeats === 'number' ? (maybeSampleRate ?? 44100) : (optsOrBeats.sampleRate ?? 44100);
        const onProgress = typeof optsOrBeats === 'object' ? optsOrBeats.onProgress : undefined;
        const onWarning = typeof optsOrBeats === 'object' ? optsOrBeats.onWarning : undefined;
        const startBeat = typeof optsOrBeats === 'object' ? (optsOrBeats.startBeat ?? 0) : 0;
        const tailSeconds = typeof optsOrBeats === 'object' ? (optsOrBeats.tailSeconds ?? 0) : 0;

        if (!Number.isFinite(durationBeats) || durationBeats <= 0) {
            throw createExportError(`Invalid export duration: ${durationBeats} beats.`);
        }

        const { renderContext, historyFrameCount, outputFrameCount } = resolveHistoryAwareRenderContext({
            durationBeats,
            startBeat,
            tailSeconds,
            sampleRate,
        });
        const {
            tracks,
            midi,
            defaultTempo,
            changes,
            durationSeconds,
            regionEndSeconds,
            projectMidiEvents,
            selectMidiEventProbability,
            projectPpqEndpoints,
            beatAtSecondsFromAnchor,
            resolveTempoAtBeat,
            processYeastMidi,
            projectChordPitch,
            evaluateAutomationValue,
            resolveArticulationId,
            projectClipControllers,
            projectChannelBend,
        } = renderContext;
        refuseUnsupportedClapAuxReturn(tracks);
        const stems = new Map<string, AudioBuffer>();
        // FX-9 — read once; each stem then plans only the routes that key a device
        // it actually renders.
        const sidechainRoutes = sidechainStore.value?.routes ?? [];
        // Every stem aligns to the same figures, each latent device's taken
        // from its own parameters rather than its live report.
        const latency = await resolveOfflineDeviceLatency(captureLiveLatencyInput(), sampleRate);

        if (!tracks || !midi) {
            onProgress?.(1);
            return stems;
        }
        if (
            !projectMidiEvents ||
            !selectMidiEventProbability ||
            !projectPpqEndpoints ||
            !projectChordPitch ||
            !resolveTempoAtBeat
        ) {
            throw new Error('Offline musical projection is not configured');
        }
        const projections = {
            projectMidiEvents,
            projectPpqEndpoints,
            beatAtSecondsFromAnchor,
            resolveTempoAtBeat,
            processYeastMidi,
            selectMidiEventProbability,
            projectChordPitch,
            evaluateAutomationValue,
            resolveArticulationId,
            projectClipControllers,
            projectChannelBend,
        };

        const toasterParentIds = new Set(
            tracks.tracks
                .filter(
                    (track) =>
                        !track.disabled &&
                        track.kind !== 'master' &&
                        shouldCreateLiveTrackStrip(track, hostsPadOutputs) &&
                        hasPadOutputHost(track.devices)
                )
                .map((track) => track.id)
        );
        const groupedPadIds = new Set(
            tracks.tracks.flatMap((track) => {
                const binding = resolveToasterPadBinding(tracks.tracks, track.id);
                return binding && toasterParentIds.has(binding.toasterParentTrackId) ? [track.id] : [];
            })
        );

        // Toaster owns its children's sound generation, so export one grouped parent stem.
        // Other muted tracks remain eligible (users may want silent-in-mixdown stems).
        const eligible = tracks.tracks.filter((time) => {
            if (time.disabled) {
                return false;
            }
            if (groupedPadIds.has(time.id)) {
                return false;
            }
            return time.kind !== 'master' && shouldCreateLiveTrackStrip(time, hostsPadOutputs);
        });
        let done = 0;

        if (eligible.length === 0) {
            onProgress?.(1);
            return stems;
        }

        const frameCount = clampRenderFrameCount({ durationSeconds, sampleRate, onWarning });
        const onStem = typeof optsOrBeats === 'object' ? optsOrBeats.onStem : undefined;
        if (typeof optsOrBeats === 'object') {
            await optsOrBeats.onStemPlan?.(
                eligible.map((track) => track.id),
                // Every stem context is stereo, and the history before the region is cropped away.
                { frameCount: Math.min(frameCount, outputFrameCount), channelCount: 2 }
            );
            checkCancel(cancellationSignal);
        }
        const failures: { trackId: string; reason: string }[] = [];
        let successful = 0;
        let consumerFailed = false;

        // Every read of "was this export cancelled" goes through this stem set's own scope signal
        // beside the shared flag. The export's finally lowers the flag, and a stem task still in
        // flight, or a settling task starting the next one, would otherwise read it lowered and
        // render on. The signal stays aborted for as long as those tasks live.
        const stemCancelSource = createRenderCancelSource(cancellationSignal);
        const isStemExportCancelled = (): boolean => isCancelRequested() || cancellationSignal.aborted;

        const renderStem = async (track: (typeof eligible)[number], index: number) => {
            checkCancel(cancellationSignal);

            // The stem is tapped at its own strip output, so it carries the delay compensation holds
            // that strip back by plus its own devices' latency. The render runs that long past the
            // stem's end so the delayed content is printed, and the head is cropped by the same
            // frames below so the stem lands on the timeline at the length the region asked for.
            const shiftFrames = planPrintedLatencyFrames({
                trackId: track.id,
                latency,
                sampleRate,
                baseFrameCount: frameCount,
                onWarning,
            });
            const boundPads = toasterParentIds.has(track.id)
                ? tracks.tracks.filter((candidate) => {
                      const binding = resolveToasterPadBinding(tracks.tracks, candidate.id);
                      return binding?.toasterParentTrackId === track.id;
                  })
                : [];
            const groupedPads = boundPads.filter(
                (candidate) => !candidate.disabled && shouldCreateLiveTrackStrip(candidate, hostsPadOutputs)
            );
            const groupedTracks = [track, ...groupedPads];
            const groupedTopology = [
                track,
                ...boundPads.map((pad) => (pad.freezeState.status === 'frozen' ? { ...pad, clips: [] } : pad)),
            ];
            // FX-9 — plan the keys before constructing the context so warmup and
            // preparation cover both the stem's own tracks and its sidechain keys.
            const stemSidechain = planStemSidechain({
                routes: sidechainRoutes,
                stemTrackIds: new Set(groupedTracks.map((groupedTrack) => groupedTrack.id)),
                allTracks: tracks.tracks,
            });
            const warmupFrames = resolveDynamicsWarmupFrameCount({
                tracks: [...groupedTracks, ...stemSidechain.keySourceTracks],
                sampleRate,
                roomFrames: MAX_OFFLINE_FRAMES - frameCount - shiftFrames,
            });
            const totalShiftFrames = shiftFrames + warmupFrames;
            const warmupDelaySeconds = warmupFrames / sampleRate;
            const stemDurationSeconds = durationSeconds + totalShiftFrames / sampleRate;
            const stemHistoryFrameCount = historyFrameCount + totalShiftFrames;
            const offlineCtx = new OfflineAudioContext(2, frameCount + totalShiftFrames, sampleRate);
            const sum = offlineDeterministicSum(offlineCtx);
            // The frame scheduler for this stem's context. One instance per
            // `OfflineAudioContext` comes back from the factory, so this stem's
            // Faust devices share it rather than colliding on shared frames.
            const scheduleFrame = makeOfflineFrameScheduler(offlineCtx);
            const pendingWorkletEvents: PendingWorkletEvent[] = [];
            const trackStripsById = new Map<string, OfflineTrackStrip>();
            const deviceEntriesByTrack = new Map<string, DeviceNodeEntry[]>();
            // Per stem, because each stem builds its own context and its own
            // devices. A stem set of N tracks would otherwise leak N stems'
            // worth of telemetry slots, and the pool is 64 for the whole page.
            try {
                // Same ordering constraint the mixdown and the freeze path apply,
                // through the same function: both out-of-band devices build their
                // worklet node synchronously inside `createOfflineTrackStrip`, so a
                // module registered afterwards is registered too late.
                await prepareOfflineContext({
                    offlineCtx,
                    tracks: [...groupedTracks, ...stemSidechain.keySourceTracks],
                    onWarning,
                });
                const buildStemStrips = async (targets: readonly (typeof groupedTracks)[number][]) => {
                    for (const candidate of targets) {
                        const built = await createOfflineTrackStrip(offlineCtx, candidate, {
                            honorMuted: false,
                            vcaMultiplier: deriveVcaMultiplier({
                                vcaGroupId: candidate.vcaGroupId,
                                tracks: tracks.tracks,
                            }),
                            onWarning,
                            cancellationSignal,
                            refuseFailedFaustDevices: true,
                            deviceLatencyMs: latency.deviceLatencyMs,
                        });
                        trackStripsById.set(candidate.id, built);
                        deviceEntriesByTrack.set(candidate.id, built.deviceEntries);
                    }
                };
                // Stems carry the track's content even when muted (M-037); VCA
                // multiplier rides the dedicated post-fader `vcaGainNode`.
                await buildStemStrips(groupedTracks);
                const strip = trackStripsById.get(track.id)!;
                if (groupedPads.length > 0) {
                    connectOfflineToasterPadRoutes({
                        tracks: groupedTopology,
                        trackStripsById,
                        deviceEntriesByTrack,
                    });
                    connectOfflinePadOutputs(groupedPads, trackStripsById, strip.inputNode, sum);
                }
                sum.connect(strip.outputNode, offlineCtx.destination);

                // FX-9 — key sources shape the stem via sidechain only and never
                // connect to `offlineCtx.destination`.
                await buildStemStrips(stemSidechain.keySourceTracks);
                if (stemSidechain.routes.length > 0) {
                    connectOfflineSidechainRoutes({
                        offlineCtx,
                        connector: sum,
                        routes: stemSidechain.routes,
                        trackStripsById,
                        deviceEntriesByTrack,
                        // FX-5 — the same alignment resolver the mixdown and the live
                        // graph use, so a stem ducks on the phase it was monitored at.
                        keyDelaySecFor: (route) => getSidechainKeyDelay(route, latency),
                    });
                }
                restoreDynamicsWarmup(warmupDelaySeconds, deviceEntriesByTrack);
                for (const groupedTrack of groupedTracks) {
                    const groupedStrip = trackStripsById.get(groupedTrack.id)!;
                    await scheduleTrackClips({
                        latency,
                        offlineCtx,
                        track: groupedTrack === track ? track : { ...groupedTrack, clips: [] },
                        midi,
                        trackInputNode: groupedStrip.inputNode,
                        trackGainNode: groupedStrip.faderNode,
                        trackPanNode: groupedStrip.panNode,
                        destination: offlineCtx.destination,
                        durationSeconds: stemDurationSeconds,
                        regionEndSeconds,
                        defaultTempo,
                        changes,
                        projections,
                        onWarning,
                        pendingWorkletEvents,
                        allTracks: groupedTopology,
                        deviceEntriesByTrack,
                        honorMuted: false,
                        regionStartBeat: 0,
                        scheduleFrame,
                        vcaMultiplier: 1,
                        warmupDelaySeconds,
                    });
                }

                // FX-9 — a key strip with no program would duck nothing, so the key
                // sources are scheduled like any other track. `destination` is still the
                // context's, matching the grouped calls: it is the scheduler's reference
                // for tail/limit handling, not a connection of this strip's output.
                for (const keySourceTrack of stemSidechain.keySourceTracks) {
                    const keyStrip = trackStripsById.get(keySourceTrack.id)!;
                    await scheduleTrackClips({
                        latency,
                        offlineCtx,
                        track: keySourceTrack,
                        midi,
                        trackInputNode: keyStrip.inputNode,
                        trackGainNode: keyStrip.faderNode,
                        trackPanNode: keyStrip.panNode,
                        destination: offlineCtx.destination,
                        durationSeconds: stemDurationSeconds,
                        regionEndSeconds,
                        defaultTempo,
                        changes,
                        projections,
                        onWarning,
                        pendingWorkletEvents,
                        allTracks: tracks.tracks,
                        deviceEntriesByTrack,
                        honorMuted: false,
                        regionStartBeat: 0,
                        scheduleFrame,
                        vcaMultiplier: 1,
                        warmupDelaySeconds,
                    });
                }

                scheduleOfflineTracksVcaAutomation({
                    projectTracks: tracks.tracks,
                    tracks: [...groupedTracks, ...stemSidechain.keySourceTracks],
                    trackStripsById,
                    latency,
                    durationSeconds: stemDurationSeconds,
                    defaultTempo,
                    changes,
                    projectPpqEndpoints: projections.projectPpqEndpoints,
                    sampleRate,
                    warmupDelaySeconds,
                });

                primeDynamicsWarmup(warmupDelaySeconds, deviceEntriesByTrack);

                schedulePendingSuspends(offlineCtx, pendingWorkletEvents, stemDurationSeconds);

                // Emit scheduling-done progress (40% of this stem's slot) before the render blocks.
                const fractAfterSchedule = (done + 0.4) / eligible.length;
                onProgress?.(fractAfterSchedule);
                await yieldToMain();

                // Same segmented kernel the mixdown uses, so a stem
                // render aborts at a real boundary instead of running to completion
                // in the background (up to MAX_CONCURRENT_RENDERS of them at once),
                // and this stem's slot advances on measured render progress rather
                // than an eased timer.
                const stemSpan = 1 / eligible.length;
                const stemTimeoutMs = Math.max(
                    MIN_RENDER_TIMEOUT_MS,
                    stemDurationSeconds * RENDER_TIMEOUT_MULTIPLIER * 1000
                );
                const buffer = await renderInSegments({
                    offlineCtx,
                    durationSeconds: stemDurationSeconds,
                    timeoutMs: stemTimeoutMs,
                    cancelSource: stemCancelSource,
                    ...collectDeviceRuntimeFailures(deviceEntriesByTrack),
                    onRenderProgress: onProgress
                        ? (fraction) => onProgress(fractAfterSchedule + fraction * (stemSpan * 0.6))
                        : undefined,
                });

                checkCancel(cancellationSignal);
                if (onStem) {
                    try {
                        await onStem(
                            track.id,
                            cropHistoryFromRenderedBuffer({
                                buffer,
                                historyFrameCount: stemHistoryFrameCount,
                                outputFrameCount,
                                borrowed: true,
                            }),
                            index,
                            eligible.length
                        );
                    } catch (error) {
                        consumerFailed = true;
                        throw error;
                    }
                    checkCancel(cancellationSignal);
                } else {
                    stems.set(
                        track.id,
                        cropHistoryFromRenderedBuffer({
                            buffer,
                            historyFrameCount: stemHistoryFrameCount,
                            outputFrameCount,
                        })
                    );
                }
                successful++;
                done++;
                onProgress?.(done / eligible.length);
            } finally {
                destroyOfflineDeviceStrategies(deviceEntriesByTrack);
            }
        };

        // A stem's consumer drains every selected format before the next context owns PCM.
        for (const [index, track] of eligible.entries()) {
            checkCancel(cancellationSignal);
            try {
                await renderStem(track, index);
            } catch (error) {
                if (consumerFailed || isStemExportCancelled() || isDeviceRefusal(error)) {
                    throw error;
                }
                const reason = error instanceof Error ? error.message : String(error);
                failures.push({ trackId: track.id, reason });
                done++;
                onProgress?.(done / eligible.length);
            }
        }

        if (failures.length > 0) {
            const detail = failures.map((failure) => `${failure.trackId} (${failure.reason})`).join('; ');
            // Nothing rendered: returning an empty set would let the dialog
            // report success over an export that contains none of the session.
            if (successful === 0) {
                throw createExportError(`No stem could be rendered. Failed tracks: ${detail}`);
            }
            onWarning?.(
                `${failures.length} of ${eligible.length} stems could not be rendered and are missing from this ` +
                    `export. Failed tracks: ${detail}`
            );
        }

        return stems;
    } finally {
        // The stem set owns its scope's lifetime: a cancelled export's flag
        // must not outlive it (#4782).
        endExportCancellationScope();
        releaseLock();
    }
};
