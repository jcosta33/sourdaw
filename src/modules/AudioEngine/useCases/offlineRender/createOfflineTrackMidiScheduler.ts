import { type Track } from '#/modules/Arrangement/stores';
import { type MidiStoreState } from '#/modules/MIDI/stores';
import { PITCH_BEND_MAX, PITCH_BEND_MIN } from '#/utils/midiData';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';
import { resolveToasterPadIndex, TOASTER_NEUTRAL_MIDI_NOTE } from '#/utils/toasterNoteProjection';

import { hasNoteExpression } from '../../engine/noteExpression';
import { type ScheduleCall } from '../../repositories/offlineScheduler/makeOfflineFrameScheduler';
import {
    type OfflineChannelBendProjector,
    type OfflineClipControllerProjector,
    type OfflineMidiEventProjector,
    type OfflineMidiProbabilitySelector,
} from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { type OfflineYeastMidiProcessor } from '../../repositories/offlineScheduler/offlineYeastMidiProcessorState';
import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';
import { getDefaultBendRangeSemitones } from '../noteExpression/getDefaultBendRangeSemitones';
import { projectNoteExpressionCurves } from '../noteExpression/projectNoteExpressionCurves';

import { YIELD_EVERY_N_NOTES } from './constants';
import { type OfflineTrackClock } from './createOfflineTrackClock';
import { createOfflineVoiceLeaf } from './createOfflineVoiceLeaf';
import {
    type OfflineScheduledMpe,
    type OfflineTrackWorkletPublisher,
    type OfflineWorkletMidiEvent,
} from './createTrackWorkletPublisher';
import { deferOfflineVoiceCreation } from './deferOfflineVoiceCreation';
import { planOfflineTrackMidiPasses } from './planOfflineTrackMidiPasses';
import { type OfflineTrackNoteTargetRoute, type OfflineTrackNoteTargets } from './resolveOfflineTrackNoteTargets';
import { type ResolvedClip } from './resolveTrackClipsWithComping';
import { selectedFrozenControllerRows } from './selectedFrozenControllerRows';
import { selectedMidiWindows } from './selectedMidiWindows';
import { type OfflineScheduleTally, type ScheduledMidiNote } from './types';
import { yieldToMain } from './yieldToMain';

type SchedulerControllerRow = NonNullable<MidiStoreState>['ccByClipId'][string][number];

type ScheduledControllerRow = {
    beat: number;
    controller: number;
    value: number;
    closesClip: boolean;
};

type OfflineChannelBendClip = Parameters<OfflineChannelBendProjector>[0]['clips'][number];

export type OfflineTrackClipPass = {
    clip: ResolvedClip;
    padIndex: number;
    sourceTrack: Track;
};

type CreateOfflineTrackMidiSchedulerInput = {
    clock: OfflineTrackClock;
    target: OfflineTrackNoteTargets;
    publisher: OfflineTrackWorkletPublisher;
    offlineCtx: OfflineAudioContext;
    midi: NonNullable<MidiStoreState>;
    trackInputNode: GainNode;
    scheduleFrame?: ScheduleCall;
    clipsToProcess: readonly OfflineTrackClipPass[];
    durationSeconds: number;
    regionStartBeat: number;
    tally?: OfflineScheduleTally;
    tallyStartSeconds: number;
    processYeastMidi: OfflineYeastMidiProcessor | null;
    projectMidiEvents: OfflineMidiEventProjector;
    selectMidiEventProbability: OfflineMidiProbabilitySelector;
    projectClipControllers?: OfflineClipControllerProjector | null;
    checkCallerAbort: () => void;
    withheldPadIndexes: ReadonlySet<number>;
};

type OfflineTrackMidiSchedulerContext = CreateOfflineTrackMidiSchedulerInput & {
    noteCount: number;
    channelBend: ReturnType<OfflineChannelBendProjector>;
    createVoiceNear: ReturnType<typeof deferOfflineVoiceCreation>;
};

export type OfflineTrackMidiScheduler = {
    projectNoteEndpoints: (
        startBeat: number,
        endBeat: number,
        toasterPadIndex: number
    ) => ReturnType<OfflineTrackClock['projectNoteEndpoints']>;
    scheduleMidiNoteBatch: (notes: readonly ScheduledMidiNote[]) => Promise<void>;
    scheduleMidiClip: (clip: OfflineTrackClipPass) => Promise<void>;
};

type ScheduleNoteTiming = {
    startTime: number;
    endTime: number;
    duration: number;
};

function clampOptional(value: number | undefined, minimum: number, maximum: number): number | undefined {
    if (value === undefined) {
        return undefined;
    }
    return Math.max(minimum, Math.min(maximum, value));
}

function resolveScheduledMpe(note: ScheduledMidiNote): OfflineScheduledMpe | undefined {
    if (!hasNoteExpression(note)) {
        return undefined;
    }

    const mpe: OfflineScheduledMpe = {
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

function projectTrackNoteEndpoints(
    context: OfflineTrackMidiSchedulerContext,
    startBeat: number,
    endBeat: number,
    toasterPadIndex: number
): ReturnType<OfflineTrackClock['projectNoteEndpoints']> {
    return context.clock.projectNoteEndpoints(
        startBeat,
        endBeat,
        toasterPadIndex,
        context.target.toasterSwingOffsetBeats
    );
}

function projectChannelBendMoves({
    projector,
    clips,
    midi,
    frameAtBeat,
}: {
    projector: OfflineChannelBendProjector | null;
    clips: readonly OfflineTrackClipPass[];
    midi: NonNullable<MidiStoreState>;
    frameAtBeat: (beat: number) => number;
}): ReturnType<OfflineChannelBendProjector> {
    if (!projector) {
        return [];
    }
    const clipsForBend = clips.flatMap<OfflineChannelBendClip>(({ clip, sourceTrack }) => {
        if (
            clip.type !== 'midi' ||
            clip.muted ||
            sourceTrack.devices.some((device) => isMidiTransformDevice(device.type))
        ) {
            return [];
        }
        const source = clip.midiTakeSource;
        if (source) {
            return selectedMidiWindows(clip).flatMap(({ passStart, passHead, passEnd, value }) => {
                if (value.pitchBends.length === 0) {
                    return [];
                }
                return [
                    {
                        clip: { startBeat: passStart, endBeat: passEnd, midiOffsetBeats: passStart },
                        controlChanges: value.controlChanges,
                        pitchBends: value.pitchBends,
                        sourceControlChanges: source.rows.controlChanges.value,
                        sourceBeatOffset: passHead - source.sourceEntryBeat,
                    },
                ];
            });
        }
        const pitchBends = midi.pitchBendByClipId[clip.id];
        if (!pitchBends?.length) {
            return [];
        }
        return [{ clip, controlChanges: midi.ccByClipId[clip.id] ?? [], pitchBends }];
    });
    // Frames order the moves, so a move before the region keeps the frame the timeline gives it, below
    // zero, rather than the clamp every note shares: the bend in force at the region start is then the last
    // one on the timeline, not the last one of the last clip in the track's clip list.
    return projector({
        clips: clipsForBend,
        frameAtBeat,
    });
}

// Toaster selects a sound by pad: fixed children use their canonical sibling
// index, while direct parent clips use the supported GM banks. MIDI 60 remains
// the neutral tuning reference in both live and offline scheduling.
function resolveInstrumentToasterPad(
    target: OfflineTrackNoteTargets,
    withheldPadIndexes: ReadonlySet<number>,
    note: ScheduledMidiNote
): number | null {
    let toasterPadIndex = note.toasterPadIndex;
    if (!target.isToaster) {
        return toasterPadIndex;
    }
    if (toasterPadIndex < 0) {
        const resolvedPad = resolveToasterPadIndex(note.pitch);
        if (resolvedPad === null) {
            return null;
        }
        toasterPadIndex = resolvedPad;
    }
    if (withheldPadIndexes.has(toasterPadIndex)) {
        return null;
    }
    return toasterPadIndex;
}

function scheduleInstrumentNote(
    context: OfflineTrackMidiSchedulerContext,
    note: ScheduledMidiNote,
    { startTime, endTime, duration }: ScheduleNoteTiming
): boolean {
    const target = context.target;
    const toasterPadIndex = resolveInstrumentToasterPad(target, context.withheldPadIndexes, note);
    if (toasterPadIndex === null) {
        return false;
    }
    let instrumentPitch = note.pitch;
    if (target.isToaster) {
        instrumentPitch = TOASTER_NEUTRAL_MIDI_NOTE;
    }
    // Live playback resolves an absent channel to the base channel
    // rather than leaving it unset, and the release is addressed to
    // the same one. Matching that here is what keeps a bounce from
    // releasing every voice at a pitch when the session releases one.
    const noteChannel = note.channel ?? 0;
    // The curves change the note after its note-on, placed as the
    // note's own start and release are and by the same projection
    // live playback uses. A pad has no voice to bend.
    let curves: ReturnType<typeof projectNoteExpressionCurves> | undefined;
    if (!target.isToaster) {
        curves = projectNoteExpressionCurves({
            note,
            channelBend: context.channelBend,
            startBeat: note.startBeat,
            beatsIntoNote: note.beatsIntoNote,
            recordedOwnBendBeat: note.recordedOwnBendBeat,
            releaseFrame: context.clock.frameAtSeconds(endTime),
            frameAtBeat: (beat) =>
                context.clock.frameAtSeconds(
                    context.clock.secondsAtBeat(beat, toasterPadIndex, target.toasterSwingOffsetBeats)
                ),
            channelBendFrameAtBeat: context.clock.frameOnTimelineAtBeat,
        });
    }
    let mpe: OfflineScheduledMpe | undefined;
    if (!target.isToaster) {
        mpe = curves?.atStart ?? resolveScheduledMpe(note);
    }
    let expressionChanges: OfflineWorkletMidiEvent['expressionChanges'];
    if (curves) {
        expressionChanges = curves.changes.map((change) => ({
            time: context.clock.secondsAtBeat(change.beat, toasterPadIndex, target.toasterSwingOffsetBeats),
            mpe: change.expression,
        }));
    }
    context.publisher.recordNote({
        time: startTime,
        type: 'on',
        pitch: instrumentPitch,
        velocity: note.velocity,
        duration,
        toasterPadIndex,
        articulationId: note.articulationId,
        channel: noteChannel,
        mpe,
        expressionChanges,
    });
    if (!target.isToaster) {
        context.publisher.recordNote({
            time: endTime,
            type: 'off',
            pitch: instrumentPitch,
            velocity: 0,
            duration: 0,
            toasterPadIndex,
            channel: noteChannel,
        });
    }
    return true;
}

function scheduleSamplerNote(
    context: OfflineTrackMidiSchedulerContext,
    route: Extract<OfflineTrackNoteTargetRoute, { kind: 'kitDef' | 'drumKit' }>,
    note: ScheduledMidiNote,
    { startTime, duration }: ScheduleNoteTiming
): boolean {
    const target = context.target;
    if (route.kind === 'kitDef') {
        const kitDef = route.kitDef;
        context.createVoiceNear(startTime, () =>
            target.voice.scheduleDrumKitNote(
                context.offlineCtx,
                createOfflineVoiceLeaf(context.offlineCtx, context.trackInputNode),
                kitDef,
                note.pitch,
                startTime,
                note.velocity,
                note.clipGain,
                target.drumKitGain,
                offlineDeterministicSum(context.offlineCtx).connect
            )
        );
        return true;
    }
    const drumKit = route.drumKit;
    context.createVoiceNear(startTime, () =>
        target.voice.scheduleKitNote(
            context.offlineCtx,
            createOfflineVoiceLeaf(context.offlineCtx, context.trackInputNode),
            drumKit,
            note.pitch,
            startTime,
            duration,
            note.velocity,
            note.clipGain,
            target.drumKitGain,
            offlineDeterministicSum(context.offlineCtx).connect
        )
    );
    return true;
}

function scheduleBuiltinNote(
    context: OfflineTrackMidiSchedulerContext,
    route: Extract<OfflineTrackNoteTargetRoute, { kind: 'builtin' }>,
    note: ScheduledMidiNote,
    { startTime, duration }: ScheduleNoteTiming
): boolean {
    const target = context.target;
    const mpe = resolveScheduledMpe(note);
    const followed = target.followSynthNote(note.startBeat, note.endBeat);
    context.createVoiceNear(startTime, () => {
        const leaf = createOfflineVoiceLeaf(context.offlineCtx, context.trackInputNode);
        const connectSum = offlineDeterministicSum(context.offlineCtx).connect;
        const synthSettings = route.synthParams;
        if (!followed) {
            target.voice.scheduleNoteOffline(
                context.offlineCtx,
                leaf,
                note.pitch,
                startTime,
                duration,
                note.velocity,
                synthSettings,
                mpe,
                note.clipGain,
                connectSum
            );
            return;
        }
        const { advance } = target.voice.scheduleAutomatedNote({
            ctx: context.offlineCtx,
            destination: leaf,
            pitch: note.pitch,
            startTime,
            duration,
            velocity: note.velocity,
            params: synthSettings,
            mpe,
            clipGain: note.clipGain,
            connectSum,
            followedParams: followed.followedParams,
        });
        // Nothing changes under a render, so the whole note is written at once, release included.
        advance({ valueAt: followed.valueAt, untilTime: Number.POSITIVE_INFINITY });
    });
    return true;
}

function scheduleResolvedRouteNote(
    context: OfflineTrackMidiSchedulerContext,
    note: ScheduledMidiNote,
    timing: ScheduleNoteTiming
): boolean {
    const route = context.target.route;
    if (route.kind === 'silent') {
        return false;
    }
    if (route.kind === 'instrument') {
        return scheduleInstrumentNote(context, note, timing);
    }
    if (route.kind === 'kitDef' || route.kind === 'drumKit') {
        return scheduleSamplerNote(context, route, note, timing);
    }
    return scheduleBuiltinNote(context, route, note, timing);
}

async function scheduleMidiNoteBatchForTrack(
    context: OfflineTrackMidiSchedulerContext,
    notes: readonly ScheduledMidiNote[]
): Promise<void> {
    // A bypassed receiver plays nothing, as it does live; no note is handed
    // to an instrument, so none is counted either.
    if (context.target.route.kind === 'silent') {
        return;
    }
    for (const note of notes) {
        context.checkCallerAbort();
        if (note.endSamples <= context.clock.regionStartSamples) {
            continue;
        }

        const startTime = context.clock.secondsAtSamples(note.startSamples);
        // A note held across the region end is released there, as the live loop seam releases it.
        const endTime = Math.min(
            context.durationSeconds,
            context.clock.delayedRegionEndSeconds,
            context.clock.timelineSecondsAtSamples(note.endSamples)
        );
        const duration = endTime - startTime;
        if (
            startTime >= context.durationSeconds ||
            startTime >= context.clock.delayedRegionEndSeconds ||
            duration <= 0
        ) {
            continue;
        }

        const timing = { startTime, endTime, duration };
        const scheduled = scheduleResolvedRouteNote(context, note, timing);
        if (!scheduled) {
            continue;
        }
        context.noteCount++;
        // Counted here, past every `continue` above, so this is the number
        // of notes an instrument was actually asked to play — not the
        // number the store holds.
        const rawEndSec = context.clock.rawSecondsAtSamples(note.endSamples);
        if (context.tally && rawEndSec > context.tallyStartSeconds) {
            context.tally.scheduledNotes++;
        }
        if (context.noteCount % YIELD_EVERY_N_NOTES === 0) {
            await yieldToMain();
        }
    }
}

function resolveClipControllerRows(
    context: OfflineTrackMidiSchedulerContext,
    clip: ResolvedClip,
    frozenSource: ResolvedClip['midiTakeSource']
): readonly ScheduledControllerRow[] | null {
    const target = context.target;
    const dispatchControl = target.dispatchControl;
    const projectClipControllers = context.projectClipControllers;
    if (!dispatchControl || !projectClipControllers) {
        return null;
    }
    let storedControllers: SchedulerControllerRow[] | undefined;
    if (!frozenSource) {
        storedControllers = context.midi.ccByClipId[clip.id];
    }
    if (!storedControllers && !frozenSource) {
        return null;
    }
    if (frozenSource) {
        return selectedFrozenControllerRows(clip, context.regionStartBeat);
    }
    return projectClipControllers({
        controlChanges: storedControllers ?? [],
        clip,
        fromBeat: context.regionStartBeat,
        toBeat: clip.endBeat,
    });
}

function scheduleClipControllers(
    context: OfflineTrackMidiSchedulerContext,
    clip: ResolvedClip,
    frozenSource: ResolvedClip['midiTakeSource']
): void {
    // A stored controller is placed by the projection live scheduling
    // uses and timed exactly as a note at its beat is. A move before
    // the region start is dropped, as a note that ends before it is:
    // the chase a mid-song start needs belongs to the transport.
    // The clip's moves at the time its closing-line move plays apply, in its own
    // order, ahead of a clip starting there, as live playback posts them.
    const controllers = resolveClipControllerRows(context, clip, frozenSource);
    if (!controllers) {
        return;
    }
    const clipControlEvents: { time: number; controller: number; value: number }[] = [];
    let closingTime: number | undefined;
    for (const controller of controllers) {
        context.checkCallerAbort();
        const { startSamples } = context.clock.samplesAtBeat(controller.beat);
        if (startSamples < context.clock.regionStartSamples) {
            continue;
        }
        const time = context.clock.secondsAtSamples(startSamples);
        if (time >= context.durationSeconds || time >= context.clock.delayedRegionEndSeconds) {
            context.publisher.recordDroppedControl({
                time,
                controller: controller.controller,
                value: controller.value,
            });
            continue;
        }
        clipControlEvents.push({ time, controller: controller.controller, value: controller.value });
        if (controller.closesClip) {
            closingTime = time;
        }
    }
    for (const event of clipControlEvents) {
        context.publisher.recordControl({
            time: event.time,
            controller: event.controller,
            value: event.value,
            atClipClose: event.time === closingTime,
        });
    }
}

async function scheduleMidiClipPass(
    context: OfflineTrackMidiSchedulerContext,
    { clip, padIndex: toasterPadIndex, sourceTrack }: OfflineTrackClipPass
): Promise<void> {
    const plan = planOfflineTrackMidiPasses({
        clock: context.clock,
        target: context.target,
        clip,
        sourceTrack,
        toasterPadIndex,
        midi: context.midi,
        processYeastMidi: context.processYeastMidi,
        projectMidiEvents: context.projectMidiEvents,
        selectMidiEventProbability: context.selectMidiEventProbability,
    });
    if (plan.skipped) {
        return;
    }

    scheduleClipControllers(context, clip, clip.midiTakeSource);

    for (let index = 0; index < plan.passCount; index++) {
        context.checkCallerAbort();
        const next = plan.passes.next();
        if (next.done) {
            break;
        }
        await scheduleMidiNoteBatchForTrack(context, next.value);
    }
}

/**
 * The offline render's MIDI scheduler for one track. It consumes the resolved
 * clock, target route and publisher; emits notes through that route and the
 * publisher, and never keeps a pending worklet queue or selects a target
 * family itself.
 */
export function createOfflineTrackMidiScheduler(
    input: CreateOfflineTrackMidiSchedulerInput
): OfflineTrackMidiScheduler {
    const channelBend = projectChannelBendMoves({
        projector: input.target.channelBendProjector,
        clips: input.clipsToProcess,
        midi: input.midi,
        frameAtBeat: input.clock.frameOnTimelineAtBeat,
    });
    const context: OfflineTrackMidiSchedulerContext = {
        ...input,
        noteCount: 0,
        channelBend,
        // Built-in voices are whole Web Audio graphs, and the context processes every connected one on every
        // render quantum, started or not. They are built just ahead of their start, at their original absolute
        // times, rather than all at once before the render.
        createVoiceNear: deferOfflineVoiceCreation(input.scheduleFrame, input.offlineCtx.sampleRate),
    };

    function projectNoteEndpoints(startBeat: number, endBeat: number, toasterPadIndex: number) {
        return projectTrackNoteEndpoints(context, startBeat, endBeat, toasterPadIndex);
    }

    function scheduleMidiNoteBatch(notes: readonly ScheduledMidiNote[]): Promise<void> {
        return scheduleMidiNoteBatchForTrack(context, notes);
    }

    function scheduleMidiClip(clip: OfflineTrackClipPass): Promise<void> {
        return scheduleMidiClipPass(context, clip);
    }

    return { projectNoteEndpoints, scheduleMidiNoteBatch, scheduleMidiClip };
}
