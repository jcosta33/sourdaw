import { deriveVcaMultiplier, shouldCreateLiveTrackStrip } from '#/modules/Arrangement/stores';
import { modulationStore } from '#/modules/Automation/stores';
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
import { hasPadOutputHost } from './deviceCapabilities/hasPadOutputHost';
import { hostsPadOutputs } from './deviceCapabilities/hostsPadOutputs';
import { panLawState } from './engineAccess/panLawState';
import { getSidechainKeyDelay } from './latencyCompensation/compensation/getSidechainKeyDelay';
import { acquireRenderLock } from './offlineRender/acquireRenderLock';
import { acquireRenderLockFromAgentRender } from './offlineRender/acquireRenderLockFromAgentRender';
import { beginExportCancellationScope } from './offlineRender/beginExportCancellationScope';
import { canPreemptAgentRender } from './offlineRender/canPreemptAgentRender';
import { captureLiveLatencyInput } from './offlineRender/captureLiveLatencyInput';
import { checkCancel } from './offlineRender/checkCancel';
import { collectDeviceRuntimeFailures } from './offlineRender/collectDeviceRuntimeFailures';
import { collectStemRoutedAllTracks } from './offlineRender/collectStemRoutedAllTracks';
import { connectOfflineOutputWithRouteDelay } from './offlineRender/connectOfflineOutputWithRouteDelay';
import { connectOfflinePadOutputs } from './offlineRender/connectOfflinePadOutputs';
import { connectOfflineStemRoutes } from './offlineRender/connectOfflineStemRoutes';
import { connectOfflineToasterPadRoutes } from './offlineRender/connectOfflineToasterPadRoutes';
import { MIN_RENDER_TIMEOUT_MS, RENDER_TIMEOUT_MULTIPLIER } from './offlineRender/constants';
import { createOfflineTrackStrip } from './offlineRender/createOfflineTrackStrip';
import { createRenderCancelSource } from './offlineRender/createRenderCancelSource';
import { cropHistoryFromRenderedBuffer } from './offlineRender/cropHistoryFromRenderedBuffer';
import { destroyOfflineDeviceStrategies } from './offlineRender/destroyOfflineDeviceStrategies';
import { endExportCancellationScope } from './offlineRender/endExportCancellationScope';
import { isCancelRequested } from './offlineRender/isCancelRequested';
import { isTrackMutedWithVca } from './offlineRender/isTrackMutedWithVca';
import { planPrintedLatencyFrames } from './offlineRender/planPrintedLatencyFrames';
import { planStemGraph } from './offlineRender/planStemGraph';
import { prepareOfflineContext } from './offlineRender/prepareOfflineContext';
import { readPlayedFrozenBufferId } from './offlineRender/readPlayedFrozenBufferId';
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

/** A device that refuses to render fails the whole stem set, not just its stem. */
function isDeviceRefusal(error: unknown): boolean {
    return (
        isFaustDeviceExportError(error) ||
        isOfflineGrinderSetupError(error) ||
        isOfflineDeviceLatencyMismatchError(error) ||
        isOfflineCompensatedDeviceDroppedError(error)
    );
}

function resolveStemAuxAllTracks<
    TTrack extends Parameters<typeof resolveToasterPadBinding>[0][number] & {
        freezeState?: { status: string };
        clips?: unknown[];
    },
>(projectTracks: readonly TTrack[], allStemTrackIds: ReadonlySet<string>): readonly TTrack[] {
    return projectTracks.map((candidate) => {
        const isToasterPad = Boolean(resolveToasterPadBinding(projectTracks, candidate.id));
        if (isToasterPad && (candidate.freezeState?.status === 'frozen' || !allStemTrackIds.has(candidate.id))) {
            return { ...candidate, clips: [] };
        }
        return candidate;
    });
}

function wireStemToasterPadRoutes({
    auxiliaryHasToasterPad,
    groupedPads,
    groupedTopology,
    projectTracks,
    trackStripsById,
    deviceEntriesByTrack,
    destination,
    sum,
}: {
    auxiliaryHasToasterPad: boolean;
    groupedPads: readonly { id: string }[];
    groupedTopology: Parameters<typeof connectOfflineToasterPadRoutes>[0]['tracks'];
    projectTracks: Parameters<typeof connectOfflineToasterPadRoutes>[0]['tracks'];
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>;
    deviceEntriesByTrack: ReadonlyMap<string, DeviceNodeEntry[]>;
    destination: AudioNode;
    sum: ReturnType<typeof offlineDeterministicSum>;
}): void {
    if (auxiliaryHasToasterPad) {
        connectOfflineToasterPadRoutes({ tracks: projectTracks, trackStripsById, deviceEntriesByTrack });
    } else if (groupedPads.length > 0) {
        connectOfflineToasterPadRoutes({ tracks: groupedTopology, trackStripsById, deviceEntriesByTrack });
    }
    if (groupedPads.length > 0) {
        connectOfflinePadOutputs(groupedPads, trackStripsById, destination, sum);
    }
}

function captureStemModulators(optsOrBeats: OfflineRenderOptions | number) {
    const supplied = typeof optsOrBeats === 'object' ? optsOrBeats.modulators : undefined;
    return structuredClone(supplied ?? modulationStore.value?.modulators ?? []);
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

        const modulators = captureStemModulators(optsOrBeats);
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

        const busTrackIds = new Set(
            tracks.tracks.filter((candidate) => candidate.kind === 'bus').map((candidate) => candidate.id)
        );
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
            const stemAllTracks = collectStemRoutedAllTracks(groupedTopology, tracks.tracks);
            const stemGraph = planStemGraph({
                stemTrackIds: new Set(groupedTracks.map((groupedTrack) => groupedTrack.id)),
                allTracks: tracks.tracks,
                sidechainRoutes,
            });
            const allStemTracks = [...groupedTracks, ...stemGraph.auxiliaryTracks];
            const warmupFrames = resolveDynamicsWarmupFrameCount({
                tracks: allStemTracks,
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
                    tracks: allStemTracks,
                    onWarning,
                });
                const buildStemStrips = async (
                    targets: readonly (typeof groupedTracks)[number][],
                    honorMuted: boolean
                ) => {
                    for (const candidate of targets) {
                        let stripTrack = candidate;
                        if (honorMuted) {
                            stripTrack = { ...candidate, muted: isTrackMutedWithVca(candidate, tracks.tracks) };
                        }
                        const built = await createOfflineTrackStrip(offlineCtx, stripTrack, {
                            honorMuted,
                            vcaMultiplier: deriveVcaMultiplier({
                                vcaGroupId: candidate.vcaGroupId,
                                tracks: tracks.tracks,
                            }),
                            onWarning,
                            cancellationSignal,
                            refuseFailedFaustDevices: true,
                            deviceLatencyMs: latency.deviceLatencyMs,
                            panLawDb: panLawState.panLawDb,
                        });
                        trackStripsById.set(candidate.id, built);
                        deviceEntriesByTrack.set(candidate.id, built.deviceEntries);
                    }
                };
                // Stems carry the track's content even when muted (M-037); VCA
                // multiplier rides the dedicated post-fader `vcaGainNode`.
                await buildStemStrips(groupedTracks, false);
                const strip = trackStripsById.get(track.id)!;
                connectOfflineOutputWithRouteDelay(offlineCtx, track.id, strip.outputNode, { latency, sum });

                // Auxiliary feeders (sends, output-routed submix sources, feeder Toaster parents)
                // and FX-9 sidechain keys honor mute/VCA mute and never connect to destination.
                await buildStemStrips(stemGraph.auxiliaryTracks, true);
                const auxiliaryHasToasterPad = stemGraph.auxiliaryTracks.some((candidate) =>
                    Boolean(resolveToasterPadBinding(tracks.tracks, candidate.id))
                );
                wireStemToasterPadRoutes({
                    auxiliaryHasToasterPad,
                    groupedPads,
                    groupedTopology,
                    projectTracks: tracks.tracks,
                    trackStripsById,
                    deviceEntriesByTrack,
                    destination: strip.inputNode,
                    sum,
                });
                const sendAutomationParamsByTrack = connectOfflineStemRoutes({
                    offlineCtx,
                    auxiliaryTracks: stemGraph.auxiliaryTracks,
                    trackStripsById,
                    busTrackIds,
                    groupedPadIds: new Set(groupedPads.map((pad) => pad.id)),
                    latency,
                    sum,
                });
                if (stemGraph.sidechainRoutes.length > 0) {
                    connectOfflineSidechainRoutes({
                        offlineCtx,
                        connector: sum,
                        routes: stemGraph.sidechainRoutes,
                        trackStripsById,
                        deviceEntriesByTrack,
                        // FX-5 — the same alignment resolver the mixdown and the live
                        // graph use, so a stem ducks on the phase it was monitored at.
                        keyDelaySecFor: (route) => getSidechainKeyDelay(route, latency),
                    });
                }
                scheduleDynamicsWarmupRestore(deviceEntriesByTrack, warmupDelaySeconds);
                for (const groupedTrack of groupedTracks) {
                    const groupedStrip = trackStripsById.get(groupedTrack.id)!;
                    await scheduleTrackClips({
                        modulators,
                        latency,
                        offlineCtx,
                        track: groupedTrack === track ? track : { ...groupedTrack, clips: [] },
                        midi,
                        trackInputNode: groupedStrip.inputNode,
                        trackPreFaderTap: groupedStrip.preFaderTap,
                        trackGainNode: groupedStrip.faderNode,
                        trackPanNode: groupedStrip.panNode,
                        trackPanLawGain: groupedStrip.panLawGain,
                        panLawDb: panLawState.panLawDb,
                        destination: offlineCtx.destination,
                        durationSeconds: stemDurationSeconds,
                        regionEndSeconds,
                        defaultTempo,
                        changes,
                        projections,
                        onWarning,
                        pendingWorkletEvents,
                        allTracks: stemAllTracks,
                        deviceEntriesByTrack,
                        honorMuted: false,
                        regionStartBeat: 0,
                        scheduleFrame,
                        vcaMultiplier: 1,
                        warmupDelaySeconds,
                    });
                }

                const allStemTrackIds = new Set(allStemTracks.map((candidate) => candidate.id));
                const auxAllTracks = resolveStemAuxAllTracks(tracks.tracks, allStemTrackIds);
                for (const auxTrack of stemGraph.auxiliaryTracks) {
                    const auxStrip = trackStripsById.get(auxTrack.id)!;
                    await scheduleTrackClips({
                        modulators,
                        latency,
                        offlineCtx,
                        track: auxTrack,
                        midi,
                        trackInputNode: auxStrip.inputNode,
                        trackPreFaderTap: auxStrip.preFaderTap,
                        trackGainNode: auxStrip.faderNode,
                        trackPanNode: auxStrip.panNode,
                        trackPanLawGain: auxStrip.panLawGain,
                        panLawDb: panLawState.panLawDb,
                        sendAutomationParams: sendAutomationParamsByTrack.get(auxTrack.id),
                        destination: offlineCtx.destination,
                        durationSeconds: stemDurationSeconds,
                        regionEndSeconds,
                        defaultTempo,
                        changes,
                        projections,
                        onWarning,
                        pendingWorkletEvents,
                        allTracks: readPlayedFrozenBufferId(auxTrack) !== null ? tracks.tracks : auxAllTracks,
                        deviceEntriesByTrack,
                        honorMuted: true,
                        regionStartBeat: 0,
                        scheduleFrame,
                        vcaMultiplier: 1,
                        warmupDelaySeconds,
                    });
                }

                scheduleOfflineTracksVcaAutomation({
                    projectTracks: tracks.tracks,
                    tracks: allStemTracks,
                    trackStripsById,
                    latency,
                    durationSeconds: stemDurationSeconds,
                    defaultTempo,
                    changes,
                    projectPpqEndpoints: projections.projectPpqEndpoints,
                    sampleRate,
                    warmupDelaySeconds,
                });

                scheduleDynamicsWarmupAttackRelease(deviceEntriesByTrack, warmupDelaySeconds);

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
