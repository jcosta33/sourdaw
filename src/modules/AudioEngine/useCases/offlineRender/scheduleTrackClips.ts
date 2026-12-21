import { getGainEnvelopeSeries, type TakeLaneStoreState, type Track } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { buildOfflineModulatorPlans, getAutomationLaneCeiling } from '#/modules/Automation/useCases';
import {
    frozenMidiTakeRepeats,
    projectFrozenMidiTakeWindow,
    selectMidiNotesForRecordingPass,
    type MidiStoreState,
} from '#/modules/MIDI/stores';
import { defaultTransportState, type TempoMapStoreState, transportStore } from '#/modules/Transport/stores';
import { automationSlewTickSecondsForGrain } from '#/utils/automationSlew';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';
import { isBeatInEnabledClipLoopWindow, resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { PITCH_BEND_MAX, PITCH_BEND_MIN } from '#/utils/midiData';
import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';
// Not `#/modules/Arrangement/useCases`. This file is the single edge that decides whether the
// 43-module knot (Arrangement, Transport, Collaboration, CrdtDocument, Yeast, MIDI, AudioEngine, …)
// is a cycle: importing that barrel here reds `deps:validate` with ~200 no-circular rows.
import { resolveToasterPadIndex, TOASTER_NEUTRAL_MIDI_NOTE } from '#/utils/toasterNoteProjection';
import { getToasterSwingOffsetBeats } from '#/utils/toasterSwingProjection';
import { applyTrackMidiFx } from '#/utils/trackMidiFx/applyTrackMidiFx';

import { hasNoteExpression, normalizeNoteExpression } from '../../engine/noteExpression';
import { resolveDrumKitBy, resolveDrumKitOutputGain } from '../../models/DrumKitSelection';
import { scheduleTrackAutomation } from '../../repositories/offlineScheduler/automationScheduling';
import { type ScheduleCall } from '../../repositories/offlineScheduler/makeOfflineFrameScheduler';
import { offlineDeviceParameterLawState } from '../../repositories/offlineScheduler/offlineDeviceParameterLawState';
import {
    type OfflineMidiEventProjector,
    type OfflineMidiArticulationResolver,
    type OfflineAutomationValueEvaluator,
    type OfflineChannelBendProjector,
    type OfflineChordPitchProjector,
    type OfflineClipControllerProjector,
    type OfflineMidiProbabilitySelector,
} from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import {
    type OfflinePpqEndpointProjector,
    type OfflineTempoAtBeatResolver,
    type OfflineBeatAtSecondsFromAnchor,
} from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { type OfflineYeastMidiProcessor } from '../../repositories/offlineScheduler/offlineYeastMidiProcessorState';
import { resolveDrumKit } from '../../services/deviceResolution';
import { audioBufferCache } from '../../stores/audioBufferCache';
import { type DeviceNodeEntry, buildDeviceChain } from '../buildDeviceChain';
import { hasPadOutputHost } from '../deviceCapabilities/hasPadOutputHost';
import { hostsPadOutputs } from '../deviceCapabilities/hostsPadOutputs';
import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';
import { getCompensationDelay } from '../latencyCompensation/compensation/getCompensationDelay';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';
import { getDefaultBendRangeSemitones } from '../noteExpression/getDefaultBendRangeSemitones';
import { projectNoteExpressionCurves } from '../noteExpression/projectNoteExpressionCurves';
import { builtinSynthVoice } from '../scheduling/builtinSynthVoice';

import { type captureOfflineSchedulingInput } from './captureOfflineSchedulingInput';
import { YIELD_EVERY_N_NOTES } from './constants';
import { createOfflineVoiceLeaf } from './createOfflineVoiceLeaf';
import { drivesTrackMixer } from './drivesTrackMixer';
import { getSourceOccurrenceOffset } from './getSourceOccurrenceOffset';
import { type OfflineRenderSessionSource } from './OfflineRenderSource';
import { projectOfflineAudioClipPlaybacks } from './projectOfflineAudioClipPlaybacks';
import { projectOfflineYeastTrackNotes } from './projectOfflineYeastTrackNotes';
import { readPlayedFrozenBufferId } from './readPlayedFrozenBufferId';
import { renderTempoTimeline } from './renderTempoTimeline';
import { resolveTrackClipsWithComping, type ResolvedClip } from './resolveTrackClipsWithComping';
import { scheduleOfflineClipSource } from './scheduleOfflineClipSource';
import { selectOfflineNoteReceiver } from './selectOfflineNoteReceiver';
import { type OfflineScheduleTally, type PendingNoteWorkletEvent, type PendingWorkletEvent } from './types';
import { yieldToMain } from './yieldToMain';

function selectedMidiWindows(clip: ResolvedClip) {
    const source = clip.midiTakeSource;
    if (!source) {
        return [];
    }
    const windows: {
        passStart: number;
        passHead: number;
        passEnd: number;
        value: NonNullable<ReturnType<typeof projectFrozenMidiTakeWindow>>;
    }[] = [];
    for (const repeat of frozenMidiTakeRepeats(source, clip, clip.startBeat, clip.endBeat)) {
        const value = projectFrozenMidiTakeWindow({
            source,
            fragment: clip,
            recordingPassIndex: clip.midiTakeRecordingPassIndex,
            absoluteOccurrenceIndex: repeat.absoluteOccurrenceIndex,
            fromBeat: clip.startBeat,
            toBeat: clip.endBeat,
        });
        if (!value) {
            throw new Error('Invalid frozen MIDI take window');
        }
        windows.push({
            passStart: repeat.startBeat,
            passHead: repeat.passHeadBeat,
            passEnd: Math.min(repeat.endBeat, clip.endBeat),
            value,
        });
    }
    return windows;
}

function selectedFrozenControllerRows(clip: ResolvedClip, regionStartBeat: number) {
    const projected = selectedMidiWindows(clip).flatMap(({ value }) => [
        ...value.controlChanges.map((row) => ({ ...row, closesClip: false })),
        ...value.closingControlChanges.map((row) => ({ ...row, closesClip: true })),
    ]);
    const admitted = projected.filter((row) =>
        row.closesClip
            ? row.beat > regionStartBeat && row.beat <= clip.endBeat
            : row.beat >= regionStartBeat && row.beat < clip.endBeat
    );
    return admitted.sort((left, right) => left.beat - right.beat);
}

/**
 * Schedule a single track's clips into the given OfflineAudioContext.
 * Shared between mixdown and stem paths to avoid duplication.
 *
 * Worklet instrument note events are pushed to `pendingWorkletEvents`
 * rather than scheduling suspend() directly — the caller must invoke
 * `schedulePendingSuspends()` once after all tracks are processed.
 */
type OfflineProjectionDependencies = {
    projectMidiEvents: OfflineMidiEventProjector;
    projectPpqEndpoints: OfflinePpqEndpointProjector;
    beatAtSecondsFromAnchor?: OfflineBeatAtSecondsFromAnchor | null;
    /**
     * Flat tempo at a beat — what a clip's buffer-content offset converts
     * through, as opposed to the integrated map `projectPpqEndpoints` walks.
     * Required: falling back to the default tempo would seek to the wrong
     * point in the source for every project carrying a tempo map, and produce
     * a plausible-sounding bounce while doing it. The callers guard for it.
     */
    resolveTempoAtBeat: OfflineTempoAtBeatResolver;
    processYeastMidi: OfflineYeastMidiProcessor | null;
    selectMidiEventProbability: OfflineMidiProbabilitySelector;
    projectChordPitch: OfflineChordPitchProjector;
    evaluateAutomationValue: OfflineAutomationValueEvaluator | null;
    resolveArticulationId?: OfflineMidiArticulationResolver | null;
    /**
     * The projection live scheduling places a clip's stored controllers with.
     * Absent, no controller reaches an instrument; the composition root sets it.
     */
    projectClipControllers?: OfflineClipControllerProjector | null;
    /**
     * The projection live scheduling reads a track's stored channel pitch bend with. Absent, no
     * stored bend reaches an instrument; the composition root sets it.
     */
    projectChannelBend?: OfflineChannelBendProjector | null;
};

type OfflineModulators = OfflineRenderSessionSource['modulators'];

export type ScheduleTrackClipsInput = {
    /** A render's captured input; `modulators` is the rack a subgraph render captured with it. */
    captured?: ReturnType<typeof captureOfflineSchedulingInput> & { modulators?: OfflineModulators };
    /**
     * The resolved compensation input of a render that captured nothing else
     * (a stem export). A captured input's own `latency` takes precedence.
     */
    latency?: LatencyCompensationInput;
    offlineCtx: OfflineAudioContext;
    track: Track;
    midi: NonNullable<MidiStoreState>;
    trackInputNode: GainNode;
    trackGainNode: GainNode;
    /**
     * The strip's pre-fader tap — where a frozen buffer enters so its
     * pre-fader sends keep feeding their buses (#4591), exactly as live
     * replay does (`scheduleFrozenTrack`). Callers that leave it unset keep
     * the buffer on the fader, which nothing taps in a render without bus
     * sends.
     */
    trackPreFaderTap?: GainNode;
    trackPanNode: StereoPannerNode;
    sendAutomationParams?: ReadonlyMap<string, AudioParam>;
    destination: AudioNode;
    durationSeconds: number;
    defaultTempo: number;
    changes: TempoMapStoreState['changes'];
    projections: OfflineProjectionDependencies;
    onWarning?: (message: string) => void;
    pendingWorkletEvents?: PendingWorkletEvent[];
    allTracks?: ReadonlyArray<Track>;
    /** Read-only: the backend that built these chains owns them and their teardown. */
    deviceEntriesByTrack?: ReadonlyMap<string, DeviceNodeEntry[]>;
    /** Full mix honors child-track mute; isolated stem/bounce renders include it. */
    honorMuted?: boolean;
    regionStartBeat?: number;
    /**
     * False bakes the take without the track's automation moves — a bounce
     * option, not an export one, so the mixdown and stem callers leave it unset.
     */
    includeAutomation?: boolean;
    /**
     * The track's VCA group master as a plain multiplier (`1` outside a group),
     * resolved by the calling render use case. A gain lane composes it into its
     * scheduled values the same way live does, so an automated VCA-member track
     * bounces at the level it plays.
     */
    vcaMultiplier?: number;
    /**
     * False drops this track's own `gain` and `pan` lanes from the render.
     *
     * Freeze passes false for its target: the fader and panner those lanes drive
     * stay live and are re-driven by `applyAutomation` when the frozen buffer is
     * replayed through them, so scheduling them here would apply every move
     * twice. Device lanes are unaffected — the device chain *is* bypassed at
     * replay, so its automation only survives if it is in the samples.
     */
    includeMixerAutomation?: boolean;
    /**
     * Accumulator the scheduler records what it actually put into the graph on.
     * Shared across every track of one render; omitted by callers that do not
     * need the observation. See `OfflineScheduleTally`.
     */
    tally?: OfflineScheduleTally;
    /** Render-time boundary after which scheduled sources belong to the returned buffer. */
    tallyStartSeconds?: number;
    /**
     * The only cancellation this scheduler observes. The process-wide export
     * flag belongs to the callers that began an export scope: a freeze or
     * bounce scheduling beside a cancelled export must not read it (#4782).
     */
    abortSignal?: AbortSignal;
    /**
     * The render's frame scheduler for its `offlineCtx`, handed down so every
     * frame-addressed lane in the render writes through the context's one
     * shared instance. Omitted means this caller cannot write such a lane at
     * all; `scheduleTrackAutomation` then fails closed instead of dropping it.
     */
    scheduleFrame?: ScheduleCall;
};

type OfflineRoutedClipEntry = { clip: ResolvedClip; padIndex: number; sourceTrack: Track };

function isRoutedMidiSourceForTarget(input: {
    candidate: Track;
    targetTrackId: string;
    allTracks: readonly Track[];
    excludedSourceIds?: ReadonlySet<string>;
    honorMuted: boolean;
}): boolean {
    const { candidate, targetTrackId, allTracks, excludedSourceIds, honorMuted } = input;
    if (candidate.id === targetTrackId || candidate.kind !== 'midi' || candidate.disabled) {
        return false;
    }
    if (
        (honorMuted && candidate.muted) ||
        !candidate.midiOutputTrackId ||
        excludedSourceIds?.has(candidate.id) ||
        readPlayedFrozenBufferId(candidate) !== null
    ) {
        return false;
    }
    return resolveMidiOutputDestinationTrack(allTracks, candidate)?.id === targetTrackId;
}

function collectRoutedMidiClipsIntoTarget(input: {
    targetTrackId: string;
    padIndex: number;
    allTracks: readonly Track[];
    excludedSourceIds?: ReadonlySet<string>;
    honorMuted: boolean;
    takeLanes: TakeLaneStoreState | null | undefined;
    tempoTimeline: ReturnType<typeof renderTempoTimeline>;
    clipsToProcess: OfflineRoutedClipEntry[];
}): void {
    const {
        targetTrackId,
        padIndex,
        allTracks,
        excludedSourceIds,
        honorMuted,
        takeLanes,
        tempoTimeline,
        clipsToProcess,
    } = input;
    for (const candidate of allTracks) {
        if (!isRoutedMidiSourceForTarget({ candidate, targetTrackId, allTracks, excludedSourceIds, honorMuted })) {
            continue;
        }
        const routedClips = resolveTrackClipsWithComping(
            candidate.id,
            candidate.clips,
            takeLanes,
            tempoTimeline
        ).filter((clip) => clip.type === 'midi');
        for (const clip of routedClips) {
            clipsToProcess.push({ clip, padIndex, sourceTrack: candidate });
        }
    }
}

function collectToasterOfflineClips(input: {
    parentTrack: Track;
    allTracks: readonly Track[];
    honorMuted: boolean;
    takeLanes: TakeLaneStoreState | null | undefined;
    tempoTimeline: ReturnType<typeof renderTempoTimeline>;
    clipsToProcess: OfflineRoutedClipEntry[];
}): ReadonlySet<string> {
    const { parentTrack, allTracks, honorMuted, takeLanes, tempoTimeline, clipsToProcess } = input;
    const toasterChildIds = new Set<string>();
    const children = allTracks.filter((time) => time.parentId === parentTrack.id);
    for (let index = 0; index < children.length; index++) {
        const childTrack = children[index];
        if (!childTrack) {
            continue;
        }
        toasterChildIds.add(childTrack.id);
        if (
            !(honorMuted && childTrack.muted) &&
            !childTrack.disabled &&
            readPlayedFrozenBufferId(childTrack) === null
        ) {
            const childClips = resolveTrackClipsWithComping(childTrack.id, childTrack.clips, takeLanes, tempoTimeline);
            for (const clip of childClips) {
                if (clip.type === 'midi' && childTrack.midiOutputTrackId) {
                    continue;
                }
                clipsToProcess.push({ clip, padIndex: index, sourceTrack: childTrack });
            }
            collectRoutedMidiClipsIntoTarget({
                targetTrackId: childTrack.id,
                padIndex: index,
                allTracks,
                honorMuted,
                takeLanes,
                tempoTimeline,
                clipsToProcess,
            });
        }
    }
    return toasterChildIds;
}

/** The render's resolved compensation input; none means the live session's figures. */
function readCompensationInput(
    captured: ScheduleTrackClipsInput['captured'],
    latency: LatencyCompensationInput | undefined
): LatencyCompensationInput | undefined {
    return captured?.latency ?? latency;
}

export async function scheduleTrackClips({
    captured,
    latency,
    offlineCtx,
    track,
    midi,
    trackInputNode,
    trackGainNode,
    trackPreFaderTap,
    trackPanNode,
    sendAutomationParams,
    destination,
    durationSeconds,
    defaultTempo,
    changes,
    projections,
    onWarning,
    pendingWorkletEvents,
    allTracks,
    deviceEntriesByTrack,
    honorMuted = true,
    regionStartBeat = 0,
    includeAutomation = true,
    vcaMultiplier = 1,
    includeMixerAutomation = true,
    tally,
    tallyStartSeconds = 0,
    abortSignal,
    scheduleFrame,
}: ScheduleTrackClipsInput): Promise<void> {
    function checkCallerAbort(): void {
        if (abortSignal?.aborted) {
            throw new Error('Render aborted');
        }
    }

    checkCallerAbort();
    const {
        evaluateAutomationValue,
        projectChordPitch,
        projectMidiEvents,
        projectPpqEndpoints,
        beatAtSecondsFromAnchor,
        processYeastMidi,
        resolveArticulationId,
        projectClipControllers,
        projectChannelBend,
        resolveTempoAtBeat,
        selectMidiEventProbability,
    } = projections;
    function projectBeatToSeconds(beat: number): number {
        return projectPpqEndpoints({
            startPpq: beat,
            endPpq: beat,
            defaultTempo,
            sampleRate: offlineCtx.sampleRate,
            changes,
        }).startSeconds;
    }
    // The flat rate at a beat, not the integrated map — a clip's source-content
    // offset answers to the tempo its material was recorded at.
    function resolveClipTempo(beat: number): number {
        return resolveTempoAtBeat({ changes, beat, defaultTempo });
    }
    // The map comp resolution writes each fragment's offset against.
    const tempoTimeline = renderTempoTimeline(projectBeatToSeconds, resolveClipTempo);
    const regionStartSec = projectBeatToSeconds(regionStartBeat);
    const compensationInput = readCompensationInput(captured, latency);
    const compensationDelay = getCompensationDelay(track.id, undefined, undefined, compensationInput);

    const allAutomationLanes = captured?.automationLanes ?? automationStore.value?.lanes ?? [];
    const buffers = captured?.buffers ?? audioBufferCache;
    const parameterLaw = captured?.deviceParameterLaw ?? offlineDeviceParameterLawState;
    const automationLanes = includeMixerAutomation
        ? allAutomationLanes
        : allAutomationLanes.filter((lane) => !drivesTrackMixer(lane, track.id));
    let deviceEntries: DeviceNodeEntry[] = [];

    const playedFrozenBufferId = readPlayedFrozenBufferId(track);
    if (playedFrozenBufferId !== null) {
        const frozenBuf = buffers.get(playedFrozenBufferId);
        if (frozenBuf) {
            // Frozen buffers render from the track's earliest clip startBeat
            // (scheduleFrozenTrack), not from timeline 0 — anchor the source
            // the same way: region exports start (regionStart - trackStart)
            // into the buffer; regions starting before the track content
            // start the buffer later at offset 0.
            const trackStartBeat = track.clips.length > 0 ? Math.min(...track.clips.map((clip) => clip.startBeat)) : 0;
            const trackStartSec = projectPpqEndpoints({
                startPpq: trackStartBeat,
                endPpq: trackStartBeat,
                defaultTempo,
                sampleRate: offlineCtx.sampleRate,
                changes,
            }).startSeconds;
            const when = Math.max(0, trackStartSec - regionStartSec);
            const bufferOffset = Math.max(0, regionStartSec - trackStartSec);
            const remaining = frozenBuf.duration - bufferOffset;
            if (remaining > 0) {
                const source = offlineCtx.createBufferSource();
                source.buffer = frozenBuf;
                // The device chain is in the samples, so trackInputNode stays
                // bypassed — but the buffer enters at the pre-fader tap, as
                // live replay does (#4591): the tap sits upstream of every
                // pre-fader send, so the buses keep their feed, and of the
                // fader, so the direct path is unchanged.
                source.connect(trackPreFaderTap ?? trackGainNode);
                source.start(when, bufferOffset, remaining);
                if (when + remaining > tallyStartSeconds) {
                    tally?.scheduledBuffers.push(frozenBuf);
                }
            }
        } else {
            onWarning?.(
                `Track "${track.name}" is frozen but its frozen buffer is missing and will be silent in the export. ` +
                    `Try unfreezing and re-freezing the track.`
            );
        }
    } else if (deviceEntriesByTrack && deviceEntriesByTrack.has(track.id)) {
        // Use pre-built device chain if provided (Pass 2 of mixdown), otherwise build it (Stems export).
        deviceEntries = deviceEntriesByTrack.get(track.id)!;
    } else {
        deviceEntries = await buildDeviceChain(offlineCtx, track.devices, trackInputNode, trackPanNode, {
            trackName: track.name,
            onWarning,
            deviceLatencyMs: compensationInput?.deviceLatencyMs,
        });
        offlineDeterministicSum(offlineCtx).connect(trackPanNode, destination);
    }

    // Apply the same region/latency corrections clip scheduling gets, so
    // automation lands on the audio it shapes (M-038).
    // AU-12: clip-scoped automation lanes gate on their clip's beat span offline
    // exactly as the live path does (applyAutomation clip-bounds gate). Raw clip
    // bounds (pre-comping) match the live `track.clips.find(id)` lookup.
    const clipBoundsById = new Map<string, { startBeat: number; endBeat: number }>();
    for (const clip of track.clips) {
        clipBoundsById.set(clip.id, { startBeat: clip.startBeat, endBeat: clip.endBeat });
    }
    // `automationMode: 'off'` stops every lane on the track driving live
    // (`applyAutomation` gates on it before gain, pan and device params alike).
    // Offline read no mode at all, so a track the monitor plays flat bounced
    // fully automated. The bounce follows the monitor.
    const trackReadsAutomation = track.automationMode !== 'off';
    if (includeAutomation) {
        // The modulator rack's mappings resolved once against the project's
        // tracks; this pass carries only the ones aimed at this track. Live
        // evaluates the same rack per tick (`applyModulationToEngine`) on top
        // of the automation below — the scheduler composes them per block in
        // that same order. The rack rides `includeAutomation` alone: live's
        // `applyModulationToEngine` has no automationMode gate (mode `off`
        // stops the track's lanes, never the mappings aimed at it), so a
        // track automated out still has its mappings evaluated here.
        const modulatorPlans = buildOfflineModulatorPlans({
            tracks: allTracks ?? [track],
            modulators: captured?.modulators,
        }).filter((plan) => plan.targetTrackId === track.id);
        scheduleTrackAutomation({
            // The mode gate stops the track's own lanes; passing none is how
            // the scheduler skips them while the modulator plans — grouped
            // independently of the lanes below — still schedule.
            lanes: trackReadsAutomation ? automationLanes : [],
            trackId: track.id,
            trackGainNode,
            trackPanNode,
            sendAutomationParams,
            deviceEntries,
            durationSeconds,
            changes,
            // The live slew runs one step per scheduler tick, and the scheduler
            // ticks every `scheduleGrainMs`. Reading the same state is what keeps
            // the bounce's slew filter identical to the monitor's at every grain,
            // not only at the shipping default.
            slewTickSeconds: automationSlewTickSecondsForGrain(
                captured?.scheduleGrainMs ??
                    transportStore.value?.scheduleGrainMs ??
                    defaultTransportState.scheduleGrainMs
            ),
            // Arrangement's own law, injected at the composition root — the audio
            // engine may not import it (see `offlineDeviceParameterLawState`).
            deviceParameterLaw: {
                acceptsAutomation: ({ deviceId, deviceType, parameterId }) => {
                    const isAutomatable = parameterLaw.isAutomatable;
                    if (!isAutomatable) {
                        return false;
                    }
                    const device = track.devices.find((candidate) => candidate.id === deviceId);
                    if (!device || device.parameterValues[parameterId] === undefined) {
                        return false;
                    }
                    return isAutomatable({ deviceType, paramId: parameterId });
                },
                clampValue: ({ deviceType, paramId, value }) =>
                    parameterLaw.clampValue?.({ deviceType, paramId, value }) ?? value,
                // The declared *type*, applied to the emitted value only. Without
                // it the bounce rendered the slew's continuous filter state for a
                // parameter the monitor delivers as an integer — a lane on
                // `bacteria/bitDepth` played 16, 14, 13, 12 and bounced 14.4,
                // 13.44, 12.864.
                quantiseValue: ({ deviceType, paramId, value }) =>
                    parameterLaw.quantiseValue?.({ deviceType, paramId, value }) ?? value,
            },
            regionStartSeconds: regionStartSec,
            regionStartBeat,
            projectBeatToSeconds,
            projectSecondsToBeat: beatAtSecondsFromAnchor
                ? (elapsedSeconds) => beatAtSecondsFromAnchor(changes, regionStartBeat, elapsedSeconds, defaultTempo)
                : undefined,
            sampleRate: offlineCtx.sampleRate,
            compensationDelaySec: compensationDelay,
            clipBoundsById,
            vcaMultiplier,
            modulatorPlans,
            // Automation's own law, read here rather than re-derived in the
            // scheduler — the same reason `deviceParameterLaw` is injected.
            resolveLaneCeiling: getAutomationLaneCeiling,
            // The frame scheduler for this context, threaded down by the root
            // that created it. A frame-addressed device lane cannot be written
            // without it and the scheduler fails closed rather than dropping
            // the lane.
            scheduleFrame,
        });
    }

    if (playedFrozenBufferId !== null) {
        return;
    }

    const clipsToProcess: OfflineRoutedClipEntry[] = [];
    for (const clip of resolveTrackClipsWithComping(track.id, track.clips, captured?.takeLanes, tempoTimeline)) {
        if (clip.type === 'midi' && track.midiOutputTrackId) {
            continue;
        }
        clipsToProcess.push({ clip, padIndex: -1, sourceTrack: track });
    }

    // Reported off the chain this render actually built, not re-derived from
    // `track.devices`: the tally must describe the graph, and a second reading
    // of release admission here could disagree with the one that placed the
    // stand-in. `detectSilentBake` reads this to refuse a bake that would
    // otherwise be excused by an automation abstention.
    if (tally) {
        for (const entry of deviceEntries) {
            if (entry.releaseWithheld && !tally.withheldDeviceTypes.includes(entry.deviceType)) {
                tally.withheldDeviceTypes.push(entry.deviceType);
            }
        }
    }

    const {
        receiver,
        instrumentEntry,
        silent: receiverSilent,
    } = selectOfflineNoteReceiver(track.devices, deviceEntries);
    const instrumentControls = instrumentEntry?.instrumentControls ?? null;
    const isToaster = instrumentEntry !== undefined && hostsPadOutputs(instrumentEntry.deviceType);
    const toasterDeviceId = isToaster ? instrumentEntry.deviceId : null;

    // If this is a Toaster track, gather all clips from its child tracks and any MIDI sources routed to them.
    let toasterChildIds: ReadonlySet<string> = new Set<string>();
    if (isToaster && allTracks) {
        toasterChildIds = collectToasterOfflineClips({
            parentTrack: track,
            allTracks,
            honorMuted,
            takeLanes: captured?.takeLanes,
            tempoTimeline,
            clipsToProcess,
        });
    }

    if (allTracks && !track.midiOutputTrackId) {
        collectRoutedMidiClipsIntoTarget({
            targetTrackId: track.id,
            padIndex: -1,
            allTracks,
            excludedSourceIds: toasterChildIds,
            honorMuted,
            takeLanes: captured?.takeLanes,
            tempoTimeline,
            clipsToProcess,
        });
    }

    type ScheduledMidiNote = {
        id: string;
        pitch: number;
        velocity: number;
        startSamples: number;
        endSamples: number;
        toasterPadIndex: number;
        articulationId?: number;
        channel?: number;
        pressure?: number;
        slide?: number;
        pitchBend?: number;
        pitchBendRangeSemitones?: number;
        /** The note's projected start, from which its recorded expression curves are placed. */
        startBeat: number;
        /** How far into the note `startBeat` is when a clip cut took its head off; the curves count from the note's start. */
        beatsIntoNote?: number;
        recordedOwnBendBeat?: number;
        expression?: NonNullable<Parameters<typeof projectNoteExpressionCurves>[0]['note']['expression']>;
        clipGain: number;
    };
    /** The clamped MPE a note carries, in the wire units project truth stores. */
    type ScheduledMpe = {
        pressure?: number;
        slide?: number;
        pitchBend?: number;
        pitchBendRangeSemitones?: number;
    };
    type WorkletMidiEvent = {
        time: number;
        type: 'on' | 'off';
        pitch: number;
        velocity: number;
        duration: number;
        toasterPadIndex: number;
        articulationId?: number;
        channel?: number;
        /** Present on a note-on whose note recorded per-note expression. */
        mpe?: ScheduledMpe;
        /** The note's recorded curve changes after its note-on, in time order. */
        expressionChanges?: { time: number; mpe: ScheduledMpe }[];
    };

    function clampOptional(value: number | undefined, minimum: number, maximum: number): number | undefined {
        if (value === undefined) {
            return undefined;
        }
        return Math.max(minimum, Math.min(maximum, value));
    }

    function resolveScheduledMpe(note: ScheduledMidiNote): ScheduledMpe | undefined {
        if (!hasNoteExpression(note)) {
            return undefined;
        }

        const mpe: ScheduledMpe = {
            pressure: clampOptional(note.pressure, 0, 127),
            slide: clampOptional(note.slide, 0, 127),
            pitchBend: clampOptional(note.pitchBend, PITCH_BEND_MIN, PITCH_BEND_MAX),
            pitchBendRangeSemitones: clampOptional(note.pitchBendRangeSemitones, 0, 127),
        };
        if (note.pitchBend !== undefined && mpe.pitchBendRangeSemitones === undefined) {
            mpe.pitchBendRangeSemitones = getDefaultBendRangeSemitones();
        }
        return mpe;
    }

    // Live playback's resolution, step for step (`scheduleMidiNotes`): a kit
    // voices the track only when a drum device is its receiving instrument, the
    // dedicated drum-voice definition wins for every drum device type, and the
    // factory kit voices only a device no definition covers.
    const receivesOnDrumKit = receiver?.kind === 'drum';
    const voice = builtinSynthVoice.read('scheduleTrackClips');
    const kitDef = receivesOnDrumKit ? resolveDrumKitBy(track.devices, voice.getDrumKitDefByIndex) : null;
    const drumKit = receivesOnDrumKit && !kitDef ? resolveDrumKit(track.devices) : null;
    const drumKitGain = resolveDrumKitOutputGain(track.devices);
    const synthParams = drumKit || kitDef || instrumentControls ? null : voice.getSynthParamsFromDevices(track.devices);
    function projectPitch({
        pitch,
        referenceBeat,
        targetBeat,
        followChordTrack = track.followChordTrack,
    }: {
        pitch: number;
        referenceBeat: number;
        targetBeat: number;
        followChordTrack?: boolean;
    }): number {
        if (!followChordTrack || drumKit || kitDef || isToaster) {
            return pitch;
        }
        return projectChordPitch({ pitch, referenceBeat, targetBeat });
    }
    const parentTrack =
        track.parentId && allTracks ? allTracks.find((candidate) => candidate.id === track.parentId) : null;
    const isToasterChild = !instrumentControls && parentTrack && hasPadOutputHost(parentTrack.devices);
    const workletEvents: WorkletMidiEvent[] = [];
    // Read off the strategy, not `instrumentControls`, like expression: only an
    // instrument whose engine honours a stored controller carries one.
    const dispatchControl = instrumentEntry?.strategy.controlChange;
    const workletControlEvents: { time: number; controller: number; value: number; atClipClose: boolean }[] = [];
    let noteCount = 0;

    function getScheduledArticulationId(articulation: string | undefined): number | undefined {
        if (!instrumentEntry) {
            return undefined;
        }
        return resolveArticulationId?.({ deviceType: instrumentEntry.deviceType, articulation }) ?? undefined;
    }

    function projectNoteEndpoints(startBeat: number, endBeat: number, toasterPadIndex: number) {
        const swingOffsetBeats =
            toasterPadIndex >= 0 && evaluateAutomationValue && toasterDeviceId
                ? getToasterSwingOffsetBeats({
                      parentTrackId: track.id,
                      toasterDeviceId,
                      automationMode: track.automationMode,
                      devices: track.devices,
                      lanes: automationLanes,
                      noteStartBeat: startBeat,
                      evaluateAutomationValue,
                  })
                : 0;
        return projectPpqEndpoints({
            startPpq: startBeat + swingOffsetBeats,
            endPpq: endBeat + swingOffsetBeats,
            defaultTempo,
            sampleRate: offlineCtx.sampleRate,
            changes,
        });
    }

    // Where the render places a beat on the timeline, before the region start clamps it: a beat before the
    // region is negative.
    function timelineSecondsAtBeat(beat: number, toasterPadIndex: number): number {
        const { startSamples } = projectNoteEndpoints(beat, beat, toasterPadIndex);
        return startSamples / offlineCtx.sampleRate + compensationDelay - regionStartSec;
    }

    // Where the render places a beat, exactly as a note's own start is placed.
    function secondsAtBeat(beat: number, toasterPadIndex: number): number {
        return Math.max(0, timelineSecondsAtBeat(beat, toasterPadIndex));
    }

    // The frame `schedulePendingSuspends` addresses an event at a given time to.
    function frameAtSeconds(seconds: number): number {
        return Math.floor(seconds * offlineCtx.sampleRate);
    }

    // The frame the timeline gives a beat, below zero before the region start: the clock the channel bend is
    // ordered on, and the one a note's own bend is compared with its moves on.
    function frameOnTimelineAtBeat(beat: number): number {
        return frameAtSeconds(timelineSecondsAtBeat(beat, -1));
    }

    // The track's stored channel pitch bend, on the clock a note at the same beat is placed on. Only an
    // instrument with an expression surface takes any (the engines that bend a held voice), as live
    // playback, and only the track's own MIDI clips that play (a muted clip does not, a clip with no note
    // list does) bend its notes, whatever the region start: a clip that ended before the region still left
    // the bend in force.
    function projectTrackChannelBend(): ReturnType<OfflineChannelBendProjector> {
        // A Yeast track's notes are the rack's, whichever instrument voices them: the stored controllers
        // take the same exclusion, live and here.
        const hasYeast = track.devices.some((device) => isMidiTransformDevice(device.type));
        if (hasYeast || !instrumentEntry?.strategy.noteExpression || !projectChannelBend) {
            return [];
        }
        const clips = clipsToProcess.flatMap<Parameters<OfflineChannelBendProjector>[0]['clips'][number]>(
            ({ clip, sourceTrack }) => {
                if (
                    clip.type !== 'midi' ||
                    clip.muted ||
                    sourceTrack.devices.some((device) => isMidiTransformDevice(device.type))
                ) {
                    return [];
                }
                if (clip.midiTakeSource) {
                    const source = clip.midiTakeSource;
                    return selectedMidiWindows(clip).flatMap(({ passStart, passHead, passEnd, value }) =>
                        value.pitchBends.length === 0
                            ? []
                            : [
                                  {
                                      clip: { startBeat: passStart, endBeat: passEnd, midiOffsetBeats: passStart },
                                      controlChanges: value.controlChanges,
                                      pitchBends: value.pitchBends,
                                      sourceControlChanges: source.rows.controlChanges.value,
                                      sourceBeatOffset: passHead - source.sourceEntryBeat,
                                  },
                              ]
                    );
                }
                const pitchBends = midi.pitchBendByClipId[clip.id];
                if (!pitchBends?.length) {
                    return [];
                }
                return [{ clip, controlChanges: midi.ccByClipId[clip.id] ?? [], pitchBends }];
            }
        );
        // Frames order the moves, so a move before the region keeps the frame the timeline gives it, below
        // zero, rather than the clamp every note shares: the bend in force at the region start is then the last
        // one on the timeline, not the last one of the last clip in the track's clip list.
        return projectChannelBend({
            clips,
            frameAtBeat: frameOnTimelineAtBeat,
        });
    }

    const channelBend = projectTrackChannelBend();

    async function scheduleMidiNoteBatch(notes: readonly ScheduledMidiNote[]): Promise<void> {
        // A bypassed receiver plays nothing, as it does live; no note is handed
        // to an instrument, so none is counted either.
        if (receiverSilent) {
            return;
        }
        for (const note of notes) {
            checkCallerAbort();
            if (note.endSamples <= regionStartSec * offlineCtx.sampleRate) {
                continue;
            }

            const rawStartSec = note.startSamples / offlineCtx.sampleRate + compensationDelay;
            const rawEndSec = note.endSamples / offlineCtx.sampleRate + compensationDelay;
            const startTime = Math.max(0, rawStartSec - regionStartSec);
            const endTime = Math.min(durationSeconds, rawEndSec - regionStartSec);
            const duration = endTime - startTime;
            if (startTime >= durationSeconds || duration <= 0) {
                continue;
            }

            if (instrumentControls) {
                // Toaster selects a sound by pad: fixed children use their
                // canonical sibling index, while direct parent clips use the
                // supported GM banks. MIDI 60 remains the neutral tuning
                // reference in both live and offline scheduling.
                let toasterPadIndex = note.toasterPadIndex;
                if (isToaster && toasterPadIndex < 0) {
                    const resolvedPad = resolveToasterPadIndex(note.pitch);
                    if (resolvedPad === null) {
                        continue;
                    }
                    toasterPadIndex = resolvedPad;
                }
                const instrumentPitch = isToaster ? TOASTER_NEUTRAL_MIDI_NOTE : note.pitch;
                // Live playback resolves an absent channel to the base channel
                // rather than leaving it unset, and the release is addressed to
                // the same one. Matching that here is what keeps a bounce from
                // releasing every voice at a pitch when the session releases one.
                const noteChannel = note.channel ?? 0;
                // The curves change the note after its note-on, placed as the
                // note's own start and release are and by the same projection
                // live playback uses. A pad has no voice to bend.
                const curves = isToaster
                    ? undefined
                    : projectNoteExpressionCurves({
                          note,
                          channelBend,
                          startBeat: note.startBeat,
                          beatsIntoNote: note.beatsIntoNote,
                          recordedOwnBendBeat: note.recordedOwnBendBeat,
                          releaseFrame: frameAtSeconds(endTime),
                          frameAtBeat: (beat) => frameAtSeconds(secondsAtBeat(beat, toasterPadIndex)),
                          channelBendFrameAtBeat: frameOnTimelineAtBeat,
                      });
                workletEvents.push({
                    time: startTime,
                    type: 'on',
                    pitch: instrumentPitch,
                    velocity: note.velocity,
                    duration,
                    toasterPadIndex,
                    articulationId: note.articulationId,
                    channel: noteChannel,
                    // Toaster addresses pads rather than note instances, so it
                    // has no voice for expression to reach.
                    mpe: isToaster ? undefined : (curves?.atStart ?? resolveScheduledMpe(note)),
                    expressionChanges: curves?.changes.map((change) => ({
                        time: secondsAtBeat(change.beat, toasterPadIndex),
                        mpe: change.expression,
                    })),
                });
                if (!isToaster) {
                    workletEvents.push({
                        time: endTime,
                        type: 'off',
                        pitch: instrumentPitch,
                        velocity: 0,
                        duration: 0,
                        toasterPadIndex,
                        channel: noteChannel,
                    });
                }
            } else if (kitDef) {
                voice.scheduleDrumKitNote(
                    offlineCtx,
                    createOfflineVoiceLeaf(offlineCtx, trackInputNode),
                    kitDef,
                    note.pitch,
                    startTime,
                    note.velocity,
                    note.clipGain,
                    drumKitGain,
                    offlineDeterministicSum(offlineCtx).connect
                );
            } else if (drumKit) {
                voice.scheduleKitNote(
                    offlineCtx,
                    createOfflineVoiceLeaf(offlineCtx, trackInputNode),
                    drumKit,
                    note.pitch,
                    startTime,
                    duration,
                    note.velocity,
                    note.clipGain,
                    drumKitGain,
                    offlineDeterministicSum(offlineCtx).connect
                );
            } else {
                const mpe = resolveScheduledMpe(note);
                voice.scheduleNoteOffline(
                    offlineCtx,
                    createOfflineVoiceLeaf(offlineCtx, trackInputNode),
                    note.pitch,
                    startTime,
                    duration,
                    note.velocity,
                    synthParams!,
                    mpe,
                    note.clipGain,
                    offlineDeterministicSum(offlineCtx).connect
                );
            }

            noteCount++;
            // Counted here, past every `continue` above, so this is the number
            // of notes an instrument was actually asked to play — not the
            // number the store holds.
            if (tally && rawEndSec > tallyStartSeconds) {
                tally.scheduledNotes++;
            }
            if (noteCount % YIELD_EVERY_N_NOTES === 0) {
                await yieldToMain();
            }
        }
    }

    const trackHasYeast = track.devices.some((device) => isMidiTransformDevice(device.type));
    const yeastSourceTracks = new Map<string, Track>();
    if (processYeastMidi && !isToasterChild) {
        for (const { sourceTrack } of clipsToProcess) {
            if (
                sourceTrack.kind === 'midi' &&
                (trackHasYeast || sourceTrack.devices.some((device) => isMidiTransformDevice(device.type)))
            ) {
                yeastSourceTracks.set(sourceTrack.id, sourceTrack);
            }
        }
    }
    for (const yeastSourceTrack of yeastSourceTracks.values()) {
        checkCallerAbort();
        if (!processYeastMidi) {
            break;
        }
        const iterations: Parameters<typeof projectOfflineYeastTrackNotes>[0]['iterations'][number][] = [];
        for (const { clip, padIndex, sourceTrack } of clipsToProcess) {
            if (sourceTrack.id !== yeastSourceTrack.id) {
                continue;
            }
            if (clip.type !== 'midi' || clip.muted || clip.endBeat <= regionStartBeat) {
                continue;
            }
            const frozenSource = clip.midiTakeSource;
            const sourceNotes = frozenSource
                ? []
                : selectMidiNotesForRecordingPass(midi.notesByClipId[clip.id] ?? [], clip.midiTakeRecordingPassIndex);
            const clipVisualLength = clip.endBeat - clip.startBeat;
            if (clipVisualLength <= 0) {
                continue;
            }
            const loopProjection = projectClipLoopExpansion({
                clipDurationBeats: clipVisualLength,
                configuredLoopLengthBeats: clip.loopLength,
                loopEnabled: clip.loopEnabled ?? false,
            });
            const loopLength = loopProjection.loopLengthBeats;
            // A frozen take repeats on its own grid; every other looping clip
            // passes on the seams its loop anchor laid down.
            const loopPassGrid = resolveClipLoopPassGrid({
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopEnabled: !frozenSource && (clip.loopEnabled ?? false),
                loopLengthBeats: loopLength,
                iterationCount: loopProjection.iterationCount,
            });
            const sourceOccurrenceOffset =
                getSourceOccurrenceOffset({
                    sourceStartBeat: clip.sourceStartBeat,
                    segmentStartBeat: clip.startBeat,
                    loopLength,
                    loopEnabled: clip.loopEnabled ?? false,
                }) + loopPassGrid.passesAheadOfAnchor;
            const frozenRepeats = frozenSource
                ? frozenMidiTakeRepeats(frozenSource, clip, clip.startBeat, clip.endBeat)
                : [];
            const firstIteration = frozenRepeats[0]?.absoluteOccurrenceIndex ?? 0;
            const iterationCount = frozenSource ? firstIteration + frozenRepeats.length : loopPassGrid.passCount;
            const loopEnabled = clip.loopEnabled ?? false;
            const midiOffsetBeats = clip.midiOffsetBeats ?? 0;
            for (let iteration = firstIteration; iteration < iterationCount; iteration++) {
                checkCallerAbort();
                // A frozen take counts its occurrences on its own grid, as live does.
                const absoluteOccurrenceIndex = sourceOccurrenceOffset + iteration;
                if (frozenSource) {
                    const frozenRepeat = frozenRepeats[iteration - firstIteration];
                    if (!frozenRepeat) {
                        throw new Error('Invalid frozen MIDI take repeat');
                    }
                    const window = projectFrozenMidiTakeWindow({
                        source: frozenSource,
                        fragment: clip,
                        recordingPassIndex: clip.midiTakeRecordingPassIndex,
                        absoluteOccurrenceIndex: iteration,
                        fromBeat: clip.startBeat,
                        toBeat: clip.endBeat,
                    });
                    if (!window) {
                        throw new Error('Invalid frozen MIDI take window');
                    }
                    const passStart = frozenRepeat.startBeat;
                    const passEnd = frozenRepeat.endBeat;
                    iterations.push({
                        sourceNotes: applyTrackMidiFx({
                            midiFx: yeastSourceTrack.midiFx,
                            notes: window.notes,
                            clip,
                            projectProbabilitySeed: midi.probabilitySeed,
                            absoluteOccurrenceIndex,
                            selectProbability: selectMidiEventProbability,
                        })
                            .filter((note) =>
                                selectMidiEventProbability({
                                    projectProbabilitySeed: midi.probabilitySeed,
                                    clipId: frozenSource.sourceClipId,
                                    eventId: note.id,
                                    absoluteOccurrenceIndex,
                                    probabilityPercent: note.probability ?? 100,
                                })
                            )
                            .map((note) => ({ ...note, startBeat: note.startBeat - passStart })),
                        clipId: frozenSource.sourceClipId,
                        clipStartBeat: clip.startBeat,
                        clipEndBeat: Math.min(clip.endBeat, passEnd),
                        iterationStartBeat: passStart,
                        loopLengthBeats: frozenRepeat.strideBeats,
                        midiOffsetBeats: 0,
                        loopEnabled: false,
                        toasterPadIndex: padIndex,
                        clipGain: clip.gain,
                    });
                    continue;
                }
                iterations.push({
                    // #5198 — the loop window owns membership on the row's
                    // stored figure before the rack ever sees it: a row past
                    // the trimmed region end, or stored at or past an
                    // anchorless loop's length, must stay silent, and a
                    // generator must never be fed it as pass input.
                    sourceNotes: applyTrackMidiFx({
                        midiFx: yeastSourceTrack.midiFx,
                        notes: sourceNotes,
                        clip,
                        projectProbabilitySeed: midi.probabilitySeed,
                        absoluteOccurrenceIndex,
                        selectProbability: selectMidiEventProbability,
                    }).filter(
                        (note) =>
                            isBeatInEnabledClipLoopWindow({
                                relativeBeat: note.startBeat - midiOffsetBeats,
                                startBeat: clip.startBeat,
                                loopOriginBeat: clip.loopOriginBeat,
                                loopLengthBeats: loopLength,
                                loopEnabled,
                            }) &&
                            selectMidiEventProbability({
                                projectProbabilitySeed: midi.probabilitySeed,
                                clipId: clip.id,
                                eventId: note.id,
                                absoluteOccurrenceIndex,
                                probabilityPercent: note.probability ?? 100,
                            })
                    ),
                    clipId: clip.id,
                    clipStartBeat: clip.startBeat,
                    clipEndBeat: clip.endBeat,
                    iterationStartBeat: loopPassGrid.firstPassStartBeat + iteration * loopLength,
                    loopLengthBeats: loopLength,
                    midiOffsetBeats,
                    loopEnabled,
                    // The same anchor pair the filter above read: the Yeast
                    // chain's own gates re-assert membership on the stored
                    // figure downstream, and they cannot evaluate the anchored
                    // window without it (#5198 review).
                    loopOriginBeat: clip.loopOriginBeat,
                    toasterPadIndex: padIndex,
                    clipGain: clip.gain,
                });
            }
        }
        if (iterations.length > 0) {
            let yeastTrackId = track.id;
            if (yeastSourceTrack.devices.some((device) => isMidiTransformDevice(device.type))) {
                yeastTrackId = yeastSourceTrack.id;
            }
            const scheduledNotes = projectOfflineYeastTrackNotes({
                trackId: yeastTrackId,
                iterations,
                sampleRate: offlineCtx.sampleRate,
                blockStartSamples: Math.floor(regionStartSec * offlineCtx.sampleRate),
                blockEndSamples: Math.ceil((regionStartSec + durationSeconds) * offlineCtx.sampleRate),
                defaultTempo,
                changes,
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                projectPitch: (pitchInput) =>
                    projectPitch({ ...pitchInput, followChordTrack: yeastSourceTrack.followChordTrack }),
            });
            await scheduleMidiNoteBatch(
                scheduledNotes.map((note) => {
                    if (note.toasterPadIndex < 0) {
                        return note;
                    }
                    const endpoints = projectNoteEndpoints(note.startBeat, note.endBeat, note.toasterPadIndex);
                    return {
                        ...note,
                        startSamples: endpoints.startSamples,
                        endSamples: endpoints.endSamples,
                    };
                })
            );
        }
    }

    for (const { clip, padIndex: toasterPadIndex, sourceTrack } of clipsToProcess) {
        checkCallerAbort();
        // Skip muted clips — they should not render audio.
        if (clip.muted) {
            continue;
        }

        // Region-bounded export: drop clips that end before the region start.
        if (clip.endBeat <= regionStartBeat) {
            continue;
        }

        const clipVisualLength = clip.endBeat - clip.startBeat;
        if (clipVisualLength <= 0) {
            onWarning?.(
                `Clip "${clip.name || clip.id}" on track "${track.name}" has zero or negative duration and was skipped.`
            );
            continue;
        }

        const loopProjection = projectClipLoopExpansion({
            clipDurationBeats: clipVisualLength,
            configuredLoopLengthBeats: clip.loopLength,
            loopEnabled: clip.loopEnabled ?? false,
        });
        const loopLen = loopProjection.loopLengthBeats;
        const maxIterations = loopProjection.iterationCount;
        const sourceOccurrenceOffset = getSourceOccurrenceOffset({
            sourceStartBeat: clip.sourceStartBeat,
            segmentStartBeat: clip.startBeat,
            loopLength: loopLen,
            loopEnabled: clip.loopEnabled ?? false,
        });

        if (clip.type === 'midi') {
            // A clip with no note list plays no notes; its stored controllers still play.
            const frozenSource = clip.midiTakeSource;
            const sourceNotes = frozenSource
                ? []
                : selectMidiNotesForRecordingPass(midi.notesByClipId[clip.id] ?? [], clip.midiTakeRecordingPassIndex);
            const hasYeast = trackHasYeast || sourceTrack.devices.some((device) => isMidiTransformDevice(device.type));
            if (isToasterChild || (hasYeast && processYeastMidi)) {
                continue;
            }

            // A stored controller is placed by the projection live scheduling
            // uses and timed exactly as a note at its beat is. A move before
            // the region start is dropped, as a note that ends before it is:
            // the chase a mid-song start needs belongs to the transport.
            // The clip's moves at the time its closing-line move plays apply, in its own
            // order, ahead of a clip starting there, as live playback posts them.
            const storedControllers = dispatchControl && !frozenSource ? midi.ccByClipId[clip.id] : undefined;
            if (dispatchControl && projectClipControllers && (storedControllers || frozenSource)) {
                const regionStartSamples = regionStartSec * offlineCtx.sampleRate;
                const clipControlEvents: { time: number; controller: number; value: number }[] = [];
                let closingTime: number | undefined;
                const controllers = frozenSource
                    ? selectedFrozenControllerRows(clip, regionStartBeat)
                    : projectClipControllers({
                          controlChanges: storedControllers ?? [],
                          clip,
                          fromBeat: regionStartBeat,
                          toBeat: clip.endBeat,
                      });
                for (const controller of controllers) {
                    checkCallerAbort();
                    const { startSamples } = projectPpqEndpoints({
                        startPpq: controller.beat,
                        endPpq: controller.beat,
                        defaultTempo,
                        sampleRate: offlineCtx.sampleRate,
                        changes,
                    });
                    if (startSamples < regionStartSamples) {
                        continue;
                    }
                    const time = Math.max(0, startSamples / offlineCtx.sampleRate + compensationDelay - regionStartSec);
                    if (time >= durationSeconds) {
                        continue;
                    }
                    clipControlEvents.push({ time, controller: controller.controller, value: controller.value });
                    if (controller.closesClip) {
                        closingTime = time;
                    }
                }
                for (const event of clipControlEvents) {
                    workletControlEvents.push({ ...event, atClipClose: event.time === closingTime });
                }
            }

            // A frozen take repeats on its own grid; every other looping clip
            // passes on the seams its loop anchor laid down.
            const loopPassGrid = resolveClipLoopPassGrid({
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopEnabled: !frozenSource && (clip.loopEnabled ?? false),
                loopLengthBeats: loopLen,
                iterationCount: maxIterations,
            });
            const frozenRepeats = frozenSource
                ? frozenMidiTakeRepeats(frozenSource, clip, clip.startBeat, clip.endBeat)
                : [];
            const firstIteration = frozenRepeats[0]?.absoluteOccurrenceIndex ?? 0;
            const lastIteration = frozenSource ? firstIteration + frozenRepeats.length : loopPassGrid.passCount;
            for (let iter = firstIteration; iter < lastIteration; iter++) {
                checkCallerAbort();
                // A frozen take counts its occurrences on its own grid, as live does.
                const absoluteOccurrenceIndex = sourceOccurrenceOffset + loopPassGrid.passesAheadOfAnchor + iter;
                const frozenRepeat = frozenRepeats[iter - firstIteration];
                if (frozenSource && !frozenRepeat) {
                    throw new Error('Invalid frozen MIDI take repeat');
                }
                const iterationStartBeat = frozenRepeat
                    ? frozenRepeat.startBeat
                    : loopPassGrid.firstPassStartBeat + iter * loopLen;
                const frozenWindow = frozenSource
                    ? projectFrozenMidiTakeWindow({
                          source: frozenSource,
                          fragment: clip,
                          recordingPassIndex: clip.midiTakeRecordingPassIndex,
                          absoluteOccurrenceIndex: iter,
                          fromBeat: clip.startBeat,
                          toBeat: clip.endBeat,
                      })
                    : null;
                if (frozenSource && !frozenWindow) {
                    throw new Error('Invalid frozen MIDI take window');
                }
                const acceptedSourceNotes = applyTrackMidiFx({
                    midiFx: sourceTrack.midiFx,
                    notes: frozenWindow?.notes ?? sourceNotes,
                    clip,
                    projectProbabilitySeed: midi.probabilitySeed,
                    absoluteOccurrenceIndex,
                    selectProbability: selectMidiEventProbability,
                }).filter((note) =>
                    selectMidiEventProbability({
                        projectProbabilitySeed: midi.probabilitySeed,
                        clipId: frozenSource?.sourceClipId ?? clip.id,
                        eventId: note.id,
                        absoluteOccurrenceIndex,
                        probabilityPercent: note.probability ?? 100,
                    })
                );
                const notes = projectMidiEvents({
                    events: acceptedSourceNotes,
                    clipId: frozenSource?.sourceClipId ?? clip.id,
                    clipStartBeat: clip.startBeat,
                    clipEndBeat: frozenRepeat ? Math.min(clip.endBeat, frozenRepeat.endBeat) : clip.endBeat,
                    iterationStartBeat,
                    loopLengthBeats: frozenRepeat ? frozenRepeat.strideBeats : loopLen,
                    midiOffsetBeats: frozenSource ? 0 : (clip.midiOffsetBeats ?? 0),
                    loopEnabled: frozenSource ? false : (clip.loopEnabled ?? false),
                    eventsAreAbsolute: frozenSource ? true : undefined,
                    loopOriginBeat: clip.loopOriginBeat,
                    phase: 'complete',
                });
                const scheduledNotes = notes.map((note) => {
                    const endpoints = projectNoteEndpoints(
                        note.startBeat,
                        note.startBeat + note.duration,
                        toasterPadIndex
                    );
                    return {
                        id: note.id,
                        pitch: projectPitch({
                            pitch: note.pitch,
                            referenceBeat: clip.startBeat,
                            targetBeat: note.startBeat,
                            followChordTrack: sourceTrack.followChordTrack,
                        }),
                        velocity: note.velocity,
                        startSamples: endpoints.startSamples,
                        endSamples: endpoints.endSamples,
                        toasterPadIndex,
                        articulationId: getScheduledArticulationId(note.articulation),
                        channel: note.channel,
                        pressure: note.pressure,
                        slide: note.slide,
                        pitchBend: note.pitchBend,
                        pitchBendRangeSemitones: note.pitchBendRangeSemitones,
                        startBeat: note.startBeat,
                        beatsIntoNote: note.beatsIntoNote,
                        recordedOwnBendBeat:
                            'recordedOwnBendBeat' in note && typeof note.recordedOwnBendBeat === 'number'
                                ? note.recordedOwnBendBeat
                                : undefined,
                        expression: note.expression,
                        clipGain: clip.gain,
                    };
                });
                await scheduleMidiNoteBatch(scheduledNotes);
            }
        } else if (clip.type === 'audio' && clip.audioBufferId) {
            const buffer = buffers.get(clip.audioBufferId);
            if (!buffer) {
                onWarning?.(
                    `Audio clip "${clip.name}" is missing its audio buffer and will be silent in the export. ` +
                        `Try re-importing the file or reloading the project.`
                );
                continue;
            }

            // The loop, trim, stretch and fade arithmetic — extracted so the
            // native export path (#2225) maps the same projection into
            // `schedule-clip` commands rather than a second copy of it. The
            // envelope reader rides along here (#2865): this render applies
            // the curve, the native one gates the clip out instead.
            const playbacks = projectOfflineAudioClipPlaybacks({
                clip,
                bufferDurationSeconds: buffer.duration,
                regionStartBeat,
                regionStartSec,
                durationSeconds,
                compensationDelay,
                projectBeatToSeconds,
                resolveTempoAtBeat: resolveClipTempo,
                readGainEnvelopeSeries: (clipId, start, end) =>
                    getGainEnvelopeSeries(clipId, start, end, captured?.gainEnvelopes),
            });
            for (const playback of playbacks) {
                checkCallerAbort();
                scheduleOfflineClipSource({
                    context: offlineCtx,
                    destinationNode: trackInputNode,
                    buffer,
                    startSec: playback.startSec,
                    bufferOffsetSec: playback.bufferOffsetSec,
                    playDuration: playback.playDuration,
                    playbackRate: playback.playbackRate,
                    clipGainValue: playback.clipGainValue,
                    envelope: playback.envelope,
                    fadeIn: playback.fadeIn,
                    fadeOut: playback.fadeOut,
                    microFadeSeconds: MICRO_FADE_SECONDS,
                });
                if (playback.rawIterEndSec > tallyStartSeconds) {
                    tally?.scheduledBuffers.push(buffer);
                }
            }
        }
    }

    if (dispatchControl && pendingWorkletEvents) {
        for (const { atClipClose, ...event } of workletControlEvents) {
            pendingWorkletEvents.push({
                type: atClipClose ? 'closing-control' : 'control',
                dispatch: dispatchControl,
                ...event,
            });
        }
    }

    if (instrumentControls && workletEvents.length > 0 && pendingWorkletEvents) {
        // Read off the strategy, not `instrumentControls`: `buildDeviceChain`
        // only ever copied `noteOn`/`noteOff` onto that, and expression is
        // present only on an instrument whose engine actually voices it.
        const dispatchExpression = instrumentEntry?.strategy.noteExpression;
        for (const event of workletEvents) {
            const pendingEvent: PendingNoteWorkletEvent = {
                time: event.time,
                type: event.type,
                pitch: event.pitch,
                velocity: event.velocity,
                instrumentControls,
                isToaster,
                toasterPadIndex: event.toasterPadIndex,
            };
            if (event.articulationId !== undefined) {
                pendingEvent.articulationId = event.articulationId;
            }
            if (event.channel !== undefined) {
                pendingEvent.channel = event.channel;
            }
            pendingWorkletEvents.push(pendingEvent);

            if (event.type !== 'on' || !dispatchExpression) {
                continue;
            }
            // Live playback posts the note-on and then this, at one sample
            // frame, so the worklet applies it to the voice that note-on just
            // started; the note's curve changes follow at their own times. The
            // recorded bend depth — the MPE member default when the note
            // predates RPN 0 decoding — is the range it was performed under,
            // and `normalizeNoteExpression` owns the conversion to engine
            // units for both paths.
            const updates: NonNullable<WorkletMidiEvent['expressionChanges']> = [];
            if (event.mpe) {
                updates.push({ time: event.time, mpe: event.mpe });
            }
            if (event.expressionChanges) {
                updates.push(...event.expressionChanges);
            }
            for (const { time, mpe } of updates) {
                const { bendSemitones, pressure, slide } = normalizeNoteExpression(mpe, mpe.pitchBendRangeSemitones);
                pendingWorkletEvents.push({
                    time,
                    type: 'expression',
                    pitch: event.pitch,
                    channel: event.channel ?? 0,
                    dispatch: dispatchExpression,
                    bendSemitones,
                    pressure,
                    slide,
                });
            }
        }
    }
}
