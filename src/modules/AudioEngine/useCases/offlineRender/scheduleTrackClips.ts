// Not `#/modules/Arrangement/useCases`. This file is the single edge that decides whether the
// 43-module knot (Arrangement, Transport, Collaboration, CrdtDocument, Yeast, MIDI, AudioEngine, …)
// is a cycle: importing that barrel here reds `deps:validate` with ~200 no-circular rows.
import { getGainEnvelopeSeries, type Track } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { buildOfflineModulatorPlans, getAutomationLaneCeiling } from '#/modules/Automation/useCases';
import { type MidiStoreState } from '#/modules/MIDI/stores';
import { defaultTransportState, type TempoMapStoreState, transportStore } from '#/modules/Transport/stores';
import { automationSlewTickSecondsForGrain } from '#/utils/automationSlew';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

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
import { audioBufferCache } from '../../stores/audioBufferCache';
import { type DeviceNodeEntry, buildDeviceChain } from '../buildDeviceChain';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { type captureOfflineSchedulingInput } from './captureOfflineSchedulingInput';
import { createOfflineDeviceAutomationLaw } from './createOfflineDeviceAutomationLaw';
import { createOfflineTrackClock, type OfflineTrackClock } from './createOfflineTrackClock';
import { createOfflineTrackMidiScheduler, type OfflineTrackClipPass } from './createOfflineTrackMidiScheduler';
import { createTrackWorkletPublisher } from './createTrackWorkletPublisher';
import { drivesTrackMixer } from './drivesTrackMixer';
import { hydrateOfflineKneadState } from './hydrateOfflineKneadState';
import { type OfflineRenderSessionSource } from './OfflineRenderSource';
import { projectOfflineAudioClipPlaybacks } from './projectOfflineAudioClipPlaybacks';
import { readPlayedFrozenBufferId } from './readPlayedFrozenBufferId';
import { resolveOfflineTrackNoteTargets } from './resolveOfflineTrackNoteTargets';
import { resolveToasterPadWithholding } from './resolveToasterPadWithholding';
import { resolveTrackClipsWithComping } from './resolveTrackClipsWithComping';
import { scheduleOfflineClipSource } from './scheduleOfflineClipSource';
import { scheduleOfflineFrozenBuffer } from './scheduleOfflineFrozenBuffer';
import { scheduleOfflineYeastSourceTracks } from './scheduleOfflineYeastSourceTracks';
import { type OfflineScheduleTally, type PendingWorkletEvent } from './types';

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

type OfflineModulators = readonly OfflineRenderSessionSource['modulators'][number][];

export type ScheduleTrackClipsInput = {
    /** A render's captured input; `modulators` is the rack a subgraph render captured with it. */
    captured?: ReturnType<typeof captureOfflineSchedulingInput> & { modulators?: OfflineModulators };
    modulators?: OfflineModulators;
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
    /**
     * Render-time seconds after which no new event starts (the region's musical
     * end, before the tail, which only carries decay), before this strip's
     * latency compensation. A note held across it is released there.
     *
     * The exports (mixdown and stems) pass it. Freeze, bounce and the other
     * subgraph renders omit it, which leaves the strip unbounded: the tracks
     * feeding their target play on past the target's end and still shape its
     * tail.
     */
    regionEndSeconds?: number;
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
    /**
     * The mix plan's Toaster pads that solo keeps out of the kit, whose shared
     * effects would otherwise sound them. Stems, freeze and bounce omit it: they
     * render a track whatever is soloed.
     */
    withheldPadTrackIds?: ReadonlySet<string>;
    /**
     * The mix plan's pad-host folders solo withholds: every pad of such a kit is
     * out of the mix except those bound to a child not in `withheldPadTrackIds`.
     */
    withheldPadHostTrackIds?: ReadonlySet<string>;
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
    /** Pre-roll seconds added to allow built-in dynamics compressors to settle before beat 0. */
    warmupDelaySeconds?: number;
    /**
     * The only cancellation this scheduler observes. The process-wide export
     * flag belongs to the callers that began an export scope: a freeze or
     * bounce scheduling beside a cancelled export must not read it (#4782).
     */
    abortSignal?: AbortSignal;
    prepareUnityAudioClip?: (buffer: AudioBuffer) => Promise<AudioBuffer>;
    /**
     * The render's frame scheduler for its `offlineCtx`, handed down so every
     * frame-addressed lane in the render writes through the context's one
     * shared instance. Omitted means this caller cannot write such a lane at
     * all; `scheduleTrackAutomation` then fails closed instead of dropping it.
     */
    scheduleFrame?: ScheduleCall;
};

type OfflineAutomationLanes = NonNullable<(typeof automationStore)['value']>['lanes'];
type OfflineAutomationContext = Pick<Parameters<typeof scheduleTrackAutomation>[0], 'lanes' | 'deviceParameterLaw'>;

function checkCallerAbort(abortSignal: AbortSignal | undefined): void {
    if (abortSignal?.aborted) {
        throw new Error('Render aborted');
    }
}

function resolveOfflineAutomationLanes(input: ScheduleTrackClipsInput): OfflineAutomationLanes {
    const allAutomationLanes = input.captured?.automationLanes ?? automationStore.value?.lanes ?? [];
    if (input.includeMixerAutomation ?? true) {
        return allAutomationLanes;
    }
    return allAutomationLanes.filter((lane) => !drivesTrackMixer(lane, input.track.id));
}

function resolveOfflineModulatorPlans(input: ScheduleTrackClipsInput, track: Track) {
    // The modulator rack's mappings resolved once against the project's tracks; this pass carries only the ones
    // aimed at this track. Live evaluates the same rack per tick (`applyModulationToEngine`) on top of the
    // automation below — the scheduler composes them per block in that same order. The rack rides
    // `includeAutomation` alone: live's `applyModulationToEngine` has no automationMode gate (mode `off` stops
    // the track's lanes, never the mappings aimed at it), so a track automated out still has its mappings
    // evaluated here.
    return buildOfflineModulatorPlans({
        tracks: input.allTracks ?? [track],
        modulators: input.captured?.modulators ?? input.modulators,
    }).filter((plan) => plan.targetTrackId === track.id);
}

async function prepareOfflineTrackChain(
    input: ScheduleTrackClipsInput,
    clock: OfflineTrackClock,
    playedFrozenBufferId: string | null
): Promise<DeviceNodeEntry[]> {
    const buffers = input.captured?.buffers ?? audioBufferCache;
    let deviceEntries: DeviceNodeEntry[] = [];
    if (playedFrozenBufferId !== null) {
        const frozenBuffer = buffers.get(playedFrozenBufferId);
        if (frozenBuffer) {
            scheduleOfflineFrozenBuffer({
                offlineCtx: input.offlineCtx,
                track: input.track,
                frozenBuffer,
                destinationNode: input.trackPreFaderTap ?? input.trackGainNode,
                regionStartSec: clock.regionStartSeconds,
                regionEndSeconds: input.regionEndSeconds,
                defaultTempo: input.defaultTempo,
                changes: input.changes,
                projectPpqEndpoints: input.projections.projectPpqEndpoints,
                compensationInput: clock.compensationInput,
                allTracks: input.allTracks,
                takeLanes: input.captured?.takeLanes,
                tempoTimeline: clock.tempoTimeline,
                warmupDelaySeconds: input.warmupDelaySeconds,
                tally: input.tally,
                tallyStartSeconds: input.tallyStartSeconds ?? 0,
            });
        } else {
            input.onWarning?.(
                `Track "${input.track.name}" is frozen but its frozen buffer is missing and will be silent in the export. ` +
                    `Try unfreezing and re-freezing the track.`
            );
        }
        return deviceEntries;
    }

    // Use pre-built device chain if provided (Pass 2 of mixdown), otherwise build it (Stems export).
    const prebuiltEntries = input.deviceEntriesByTrack?.get(input.track.id);
    if (prebuiltEntries) {
        deviceEntries = prebuiltEntries;
    } else {
        deviceEntries = await buildDeviceChain(
            input.offlineCtx,
            input.track.devices,
            input.trackInputNode,
            input.trackPanNode,
            {
                trackName: input.track.name,
                onWarning: input.onWarning,
                deviceLatencyMs: clock.compensationInput?.deviceLatencyMs,
            }
        );
        offlineDeterministicSum(input.offlineCtx).connect(input.trackPanNode, input.destination);
    }
    return deviceEntries;
}

function prepareOfflineTrackAutomation(
    input: ScheduleTrackClipsInput,
    clock: OfflineTrackClock,
    deviceEntries: DeviceNodeEntry[],
    { lanes, deviceParameterLaw }: OfflineAutomationContext
): ReturnType<typeof buildOfflineModulatorPlans> {
    const track = input.track;
    // Apply the same region/latency corrections clip scheduling gets, so automation lands on the audio it shapes (M-038).
    // AU-12: clip-scoped automation lanes gate on their clip's beat span offline exactly as the live path does
    // (applyAutomation clip-bounds gate). Raw clip bounds (pre-comping) match the live `track.clips.find(id)` lookup.
    const clipBoundsById = new Map<string, { startBeat: number; endBeat: number }>();
    for (const clip of track.clips) {
        clipBoundsById.set(clip.id, { startBeat: clip.startBeat, endBeat: clip.endBeat });
    }
    // `automationMode: 'off'` stops every lane on the track driving live (`applyAutomation` gates on it before gain,
    // pan and device params alike). Offline read no mode at all, so a track the monitor plays flat bounced fully
    // automated. The bounce follows the monitor.
    const trackReadsAutomation = track.automationMode !== 'off';
    let modulatorPlans: ReturnType<typeof buildOfflineModulatorPlans> = [];
    if (input.includeAutomation ?? true) {
        modulatorPlans = resolveOfflineModulatorPlans(input, track);
        let scheduledLanes = lanes;
        // The mode gate stops the track's own lanes; passing none is how the scheduler skips them while the
        // modulator plans — grouped independently of the lanes below — still schedule.
        if (!trackReadsAutomation) {
            scheduledLanes = [];
        }
        scheduleTrackAutomation({
            lanes: scheduledLanes,
            trackId: track.id,
            trackGainNode: input.trackGainNode,
            trackPanNode: input.trackPanNode,
            sendAutomationParams: input.sendAutomationParams,
            deviceEntries,
            durationSeconds: input.durationSeconds,
            changes: input.changes,
            // The live slew runs one step per scheduler tick, and the scheduler ticks every `scheduleGrainMs`. Reading
            // the same state is what keeps the bounce's slew filter identical to the monitor's at every grain, not only
            // at the shipping default.
            slewTickSeconds: automationSlewTickSecondsForGrain(
                input.captured?.scheduleGrainMs ??
                    transportStore.value?.scheduleGrainMs ??
                    defaultTransportState.scheduleGrainMs
            ),
            deviceParameterLaw,
            regionStartSeconds: clock.regionStartSeconds,
            regionStartBeat: clock.regionStartBeat,
            projectBeatToSeconds: clock.projectBeatToSeconds,
            projectSecondsToBeat: clock.projectSecondsToBeat,
            sampleRate: input.offlineCtx.sampleRate,
            compensationDelaySec: clock.compensationDelaySeconds,
            clipBoundsById,
            vcaMultiplier: input.vcaMultiplier ?? 1,
            modulatorPlans,
            // Automation's own law, read here rather than re-derived in the
            // scheduler — the same reason `deviceParameterLaw` is injected.
            resolveLaneCeiling: getAutomationLaneCeiling,
            // The frame scheduler for this context, threaded down by the root that created it. A frame-addressed device
            // lane cannot be written without it and the scheduler fails closed rather than dropping the lane.
            scheduleFrame: input.scheduleFrame,
        });
    }
    return modulatorPlans;
}

async function prepareOfflineTrackRender(input: ScheduleTrackClipsInput) {
    const clock = createOfflineTrackClock({
        trackId: input.track.id,
        sampleRate: input.offlineCtx.sampleRate,
        defaultTempo: input.defaultTempo,
        changes: input.changes,
        regionStartBeat: input.regionStartBeat ?? 0,
        regionEndSeconds: input.regionEndSeconds,
        warmupDelaySeconds: input.warmupDelaySeconds,
        captured: input.captured,
        latency: input.latency,
        projectPpqEndpoints: input.projections.projectPpqEndpoints,
        resolveTempoAtBeat: input.projections.resolveTempoAtBeat,
        beatAtSecondsFromAnchor: input.projections.beatAtSecondsFromAnchor,
    });
    const automationLanes = resolveOfflineAutomationLanes(input);
    const parameterLaw = input.captured?.deviceParameterLaw ?? offlineDeviceParameterLawState;
    // Arrangement's own law, injected at the composition root — the audio engine may not import it (see
    // `offlineDeviceParameterLawState`). Device lanes and the built-in synth's lanes share it.
    const deviceParameterLaw = createOfflineDeviceAutomationLaw(input.track.devices, parameterLaw);
    const automationContext: OfflineAutomationContext = { lanes: automationLanes, deviceParameterLaw };
    const playedFrozenBufferId = readPlayedFrozenBufferId(input.track);
    const deviceEntries = await prepareOfflineTrackChain(input, clock, playedFrozenBufferId);
    hydrateOfflineKneadState({
        clips: input.track.clips,
        deviceEntries,
        projectBeatToSeconds: clock.projectBeatToSeconds,
        resolveTempoAtBeat: clock.resolveClipTempo,
        // Playback's transport clock at the worklet input is the clip's song time plus its scheduled compensation.
        // Offline adds the warm-up to that delay, so the clock removes it rather than the compensation.
        regionStartSeconds: clock.regionStartSeconds,
        warmupDelaySeconds: input.warmupDelaySeconds,
    });
    const modulatorPlans = prepareOfflineTrackAutomation(input, clock, deviceEntries, automationContext);
    return {
        clock,
        playedFrozenBufferId,
        deviceEntries,
        automationLanes,
        modulatorPlans,
        deviceParameterLaw,
    };
}

function lookupAudioClipPreparation(
    input: ScheduleTrackClipsInput,
    buffer: AudioBuffer,
    playbackRate: number
): Promise<AudioBuffer> | undefined {
    if (!input.prepareUnityAudioClip) {
        return undefined;
    }
    if (playbackRate !== 1) {
        return undefined;
    }
    if (buffer.sampleRate === input.offlineCtx.sampleRate) {
        return undefined;
    }
    return input.prepareUnityAudioClip(buffer);
}

async function scheduleOfflineAudioClipPass(
    input: ScheduleTrackClipsInput,
    clock: OfflineTrackClock,
    clip: OfflineTrackClipPass['clip'],
    abortSignal: AbortSignal | undefined
): Promise<void> {
    if (!clip.audioBufferId) {
        return;
    }
    const buffers = input.captured?.buffers ?? audioBufferCache;
    const buffer = buffers.get(clip.audioBufferId);
    if (!buffer) {
        input.onWarning?.(
            `Audio clip "${clip.name}" is missing its audio buffer and will be silent in the export. ` +
                `Try re-importing the file or reloading the project.`
        );
        return;
    }

    // The loop, trim, stretch and fade arithmetic — extracted so the native export path (#2225) maps the same
    // projection into `schedule-clip` commands rather than a second copy of it. The envelope reader rides along here
    // (#2865): this render applies the curve, the native one gates the clip out instead.
    const playbacks = projectOfflineAudioClipPlaybacks({
        clip,
        bufferDurationSeconds: buffer.duration,
        regionStartBeat: input.regionStartBeat ?? 0,
        regionStartSec: clock.regionStartSeconds,
        durationSeconds: input.durationSeconds,
        regionEndSeconds: input.regionEndSeconds,
        compensationDelay: clock.compensationDelaySeconds,
        projectBeatToSeconds: clock.projectBeatToSeconds,
        resolveTempoAtBeat: clock.resolveClipTempo,
        readGainEnvelopeSeries: (clipId, start, end) =>
            getGainEnvelopeSeries(clipId, start, end, input.captured?.gainEnvelopes),
    });
    for (const playback of playbacks) {
        checkCallerAbort(abortSignal);
        const preparation = lookupAudioClipPreparation(input, buffer, playback.playbackRate);
        let scheduledBuffer = buffer;
        if (preparation) {
            scheduledBuffer = await preparation;
            checkCallerAbort(abortSignal);
        }
        scheduleOfflineClipSource({
            context: input.offlineCtx,
            destinationNode: input.trackInputNode,
            buffer: scheduledBuffer,
            startSec: playback.startSec,
            bufferOffsetSec: playback.bufferOffsetSec,
            playDuration: playback.playDuration,
            cutAfterSec: playback.cutAfterSec,
            playbackRate: playback.playbackRate,
            clipGainValue: playback.clipGainValue,
            envelope: playback.envelope,
            fadeIn: playback.fadeIn,
            fadeOut: playback.fadeOut,
            microFadeSeconds: MICRO_FADE_SECONDS,
        });
        if (playback.rawIterEndSec > (input.tallyStartSeconds ?? 0)) {
            input.tally?.scheduledBuffers.push(buffer);
        }
    }
}

async function scheduleOfflineTrackClipLoop(
    input: ScheduleTrackClipsInput,
    clock: OfflineTrackClock,
    scheduler: ReturnType<typeof createOfflineTrackMidiScheduler>,
    clipsToProcess: readonly OfflineTrackClipPass[]
): Promise<void> {
    const regionStartBeat = input.regionStartBeat ?? 0;
    for (const pass of clipsToProcess) {
        const clip = pass.clip;
        checkCallerAbort(input.abortSignal);
        if (clip.muted) {
            continue;
        }

        if (clip.endBeat <= regionStartBeat) {
            continue;
        }

        const clipVisualLength = clip.endBeat - clip.startBeat;
        if (clipVisualLength <= 0) {
            input.onWarning?.(
                `Clip "${clip.name || clip.id}" on track "${input.track.name}" has zero or negative duration and was skipped.`
            );
            continue;
        }

        if (clip.type === 'midi') {
            await scheduler.scheduleMidiClip(pass);
            continue;
        }
        if (clip.type === 'audio' && clip.audioBufferId) {
            await scheduleOfflineAudioClipPass(input, clock, clip, input.abortSignal);
        }
    }
}

async function runTrackMidiPipeline(
    input: ScheduleTrackClipsInput,
    clock: OfflineTrackClock,
    target: ReturnType<typeof resolveOfflineTrackNoteTargets>,
    clipsToProcess: readonly OfflineTrackClipPass[]
): Promise<void> {
    const publisher = createTrackWorkletPublisher({
        target,
        pendingWorkletEvents: input.pendingWorkletEvents,
        durationSeconds: input.durationSeconds,
        delayedRegionEndSeconds: clock.delayedRegionEndSeconds,
    });
    function checkAbort(): void {
        checkCallerAbort(input.abortSignal);
    }
    const withheldPadIndexes = resolveToasterPadWithholding(input.track, target.isToaster, {
        allTracks: input.allTracks,
        withheldPadHostTrackIds: input.withheldPadHostTrackIds,
        withheldPadTrackIds: input.withheldPadTrackIds,
    }).withheldPadIndexes;
    const scheduler = createOfflineTrackMidiScheduler({
        clock,
        target,
        publisher,
        offlineCtx: input.offlineCtx,
        midi: input.midi,
        trackInputNode: input.trackInputNode,
        scheduleFrame: input.scheduleFrame,
        clipsToProcess,
        durationSeconds: input.durationSeconds,
        regionStartBeat: input.regionStartBeat ?? 0,
        tally: input.tally,
        tallyStartSeconds: input.tallyStartSeconds ?? 0,
        processYeastMidi: input.projections.processYeastMidi,
        projectMidiEvents: input.projections.projectMidiEvents,
        selectMidiEventProbability: input.projections.selectMidiEventProbability,
        projectClipControllers: input.projections.projectClipControllers,
        checkCallerAbort: checkAbort,
        withheldPadIndexes,
    });
    await scheduleOfflineYeastSourceTracks({
        clipsToProcess,
        midi: input.midi,
        processYeastMidi: input.projections.processYeastMidi,
        isToasterChild: target.isToasterChild,
        checkCallerAbort: checkAbort,
        regionStartBeat: input.regionStartBeat ?? 0,
        regionStartSec: clock.regionStartSeconds,
        durationSeconds: input.durationSeconds,
        regionBoundSeconds: clock.regionBoundSeconds,
        defaultTempo: input.defaultTempo,
        changes: input.changes,
        sampleRate: input.offlineCtx.sampleRate,
        selectMidiEventProbability: input.projections.selectMidiEventProbability,
        projectMidiEvents: input.projections.projectMidiEvents,
        projectPpqEndpoints: input.projections.projectPpqEndpoints,
        projectPitch: target.projectPitch,
        projectNoteEndpoints: scheduler.projectNoteEndpoints,
        scheduleMidiNoteBatch: scheduler.scheduleMidiNoteBatch,
    });
    await scheduleOfflineTrackClipLoop(input, clock, scheduler, clipsToProcess);
    publisher.flush();
}

export async function scheduleTrackClips(input: ScheduleTrackClipsInput): Promise<void> {
    checkCallerAbort(input.abortSignal);
    const prepared = await prepareOfflineTrackRender(input);
    if (prepared.playedFrozenBufferId !== null) {
        return;
    }
    const { clock, deviceEntries, automationLanes, modulatorPlans, deviceParameterLaw } = prepared;
    const clipsToProcess: OfflineTrackClipPass[] = [];
    for (const clip of resolveTrackClipsWithComping(
        input.track.id,
        input.track.clips,
        input.captured?.takeLanes,
        clock.tempoTimeline
    )) {
        clipsToProcess.push({ clip, padIndex: -1, sourceTrack: input.track });
    }

    // Reported off the chain this render actually built, not re-derived from `track.devices`: the tally must describe
    // the graph, and a second reading of release admission here could disagree with the one that placed the stand-in.
    // `detectSilentBake` reads this to refuse a bake that would otherwise be excused by an automation abstention.
    if (input.tally) {
        for (const entry of deviceEntries.filter((candidate) => candidate.releaseWithheld)) {
            if (!input.tally.withheldDeviceTypes.includes(entry.deviceType)) {
                input.tally.withheldDeviceTypes.push(entry.deviceType);
            }
        }
    }

    const target = resolveOfflineTrackNoteTargets({
        track: input.track,
        allTracks: input.allTracks,
        deviceEntries,
        lanes: automationLanes,
        modulators: modulatorPlans,
        includeAutomation: input.includeAutomation !== false,
        deviceParameterLaw,
        evaluateAutomationValue: input.projections.evaluateAutomationValue,
        beatAtSecondsFromAnchor: input.projections.beatAtSecondsFromAnchor,
        projectChordPitch: input.projections.projectChordPitch,
        resolveArticulationId: input.projections.resolveArticulationId,
        projectChannelBend: input.projections.projectChannelBend,
        changes: input.changes,
        defaultTempo: input.defaultTempo,
        regionStartSeconds: clock.regionStartSeconds,
        compensationDelaySeconds: clock.compensationDelaySeconds,
        sampleRate: input.offlineCtx.sampleRate,
    });

    const withholding = resolveToasterPadWithholding(input.track, target.isToaster, {
        allTracks: input.allTracks,
        withheldPadHostTrackIds: input.withheldPadHostTrackIds,
        withheldPadTrackIds: input.withheldPadTrackIds,
    });

    if (target.isToaster && input.allTracks) {
        const children = input.allTracks.filter((candidate) => candidate.parentId === input.track.id);
        const playableChildren = children
            .map((childTrack, index) => ({ childTrack, index }))
            .filter(({ childTrack }) => !withholding.isPadKeptOutOfKit(childTrack, input.honorMuted !== false));
        for (const { childTrack, index } of playableChildren) {
            const childClips = resolveTrackClipsWithComping(
                childTrack.id,
                childTrack.clips,
                input.captured?.takeLanes,
                clock.tempoTimeline
            );
            clipsToProcess.push(...childClips.map((clip) => ({ clip, padIndex: index, sourceTrack: childTrack })));
        }
    }
    await runTrackMidiPipeline(input, clock, target, clipsToProcess);
}
