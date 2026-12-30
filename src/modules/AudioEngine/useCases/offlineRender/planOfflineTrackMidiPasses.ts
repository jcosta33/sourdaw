import { type Track } from '#/modules/Arrangement/stores';
import {
    frozenMidiTakeRepeats,
    type MidiStoreState,
    projectFrozenMidiTakeWindow,
    selectMidiNotesForRecordingPass,
} from '#/modules/MIDI/stores';
import { resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { applyTrackMidiFx } from '#/utils/trackMidiFx/applyTrackMidiFx';

import {
    type OfflineMidiEventProjector,
    type OfflineMidiProbabilitySelector,
} from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { type OfflineYeastMidiProcessor } from '../../repositories/offlineScheduler/offlineYeastMidiProcessorState';
import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';

import { type OfflineTrackClock } from './createOfflineTrackClock';
import { getSourceOccurrenceOffset } from './getSourceOccurrenceOffset';
import { type OfflineTrackNoteTargets } from './resolveOfflineTrackNoteTargets';
import { type ResolvedClip } from './resolveTrackClipsWithComping';
import { type ScheduledMidiNote } from './types';

type SchedulerMidiNote = NonNullable<MidiStoreState>['notesByClipId'][string][number];

type SchedulerProjectedNote = SchedulerMidiNote & {
    beatsIntoNote?: number;
    recordedOwnBendBeat?: number;
};

export type PlanOfflineTrackMidiPassesInput = {
    clock: OfflineTrackClock;
    target: OfflineTrackNoteTargets;
    clip: ResolvedClip;
    sourceTrack: Track;
    toasterPadIndex: number;
    midi: NonNullable<MidiStoreState>;
    processYeastMidi: OfflineYeastMidiProcessor | null;
    projectMidiEvents: OfflineMidiEventProjector;
    selectMidiEventProbability: OfflineMidiProbabilitySelector;
};

export type OfflineTrackMidiPassPlan = {
    skipped: boolean;
    passCount: number;
    passes: IterableIterator<ScheduledMidiNote[]>;
};

type OfflineTrackMidiPassState = {
    clip: ResolvedClip;
    sourceTrack: Track;
    toasterPadIndex: number;
    frozenSource: ResolvedClip['midiTakeSource'];
    sourceNotes: readonly SchedulerMidiNote[];
    loopLen: number;
    maxIterations: number;
    sourceOccurrenceOffset: number;
};

type OfflineTrackClipLoopState = OfflineTrackMidiPassState & {
    loopPassGrid: ReturnType<typeof resolveClipLoopPassGrid>;
    frozenRepeats: ReturnType<typeof frozenMidiTakeRepeats>;
    firstIteration: number;
    passCount: number;
};

type OfflineTrackClipIteration = {
    frozenWindow: ReturnType<typeof projectFrozenMidiTakeWindow> | null;
    frozenRepeat: ReturnType<typeof frozenMidiTakeRepeats>[number] | undefined;
    iterationStartBeat: number;
    absoluteOccurrenceIndex: number;
};

function projectClipNote({
    input,
    clip,
    note,
    toasterPadIndex,
    sourceTrack,
}: {
    input: PlanOfflineTrackMidiPassesInput;
    clip: ResolvedClip;
    note: SchedulerProjectedNote;
    toasterPadIndex: number;
    sourceTrack: Track;
}): ScheduledMidiNote {
    const endpoints = input.clock.projectNoteEndpoints(
        note.startBeat,
        note.startBeat + note.duration,
        toasterPadIndex,
        input.target.toasterSwingOffsetBeats
    );
    let recordedOwnBendBeat: number | undefined;
    if ('recordedOwnBendBeat' in note && typeof note.recordedOwnBendBeat === 'number') {
        recordedOwnBendBeat = note.recordedOwnBendBeat;
    }
    return {
        id: note.id,
        pitch: input.target.projectPitch({
            pitch: note.pitch,
            referenceBeat: clip.startBeat,
            targetBeat: note.startBeat,
            followChordTrack: sourceTrack.followChordTrack,
        }),
        velocity: note.velocity,
        startSamples: endpoints.startSamples,
        endSamples: endpoints.endSamples,
        toasterPadIndex,
        articulationId: input.target.getScheduledArticulationId(note.articulation),
        channel: note.channel,
        pressure: note.pressure,
        slide: note.slide,
        pitchBend: note.pitchBend,
        pitchBendRangeSemitones: note.pitchBendRangeSemitones,
        startBeat: note.startBeat,
        endBeat: note.startBeat + note.duration,
        beatsIntoNote: note.beatsIntoNote,
        recordedOwnBendBeat,
        expression: note.expression,
        clipGain: clip.gain,
    };
}

function projectScheduledClipNotes(
    input: PlanOfflineTrackMidiPassesInput,
    state: OfflineTrackClipLoopState,
    iteration: OfflineTrackClipIteration
): ScheduledMidiNote[] {
    const notesForPass = iteration.frozenWindow?.notes ?? state.sourceNotes;
    const acceptedSourceNotes = applyTrackMidiFx({
        midiFx: state.sourceTrack.midiFx,
        notes: notesForPass,
        clip: state.clip,
        projectProbabilitySeed: input.midi.probabilitySeed,
        absoluteOccurrenceIndex: iteration.absoluteOccurrenceIndex,
        selectProbability: input.selectMidiEventProbability,
    }).filter((note) =>
        input.selectMidiEventProbability({
            projectProbabilitySeed: input.midi.probabilitySeed,
            clipId: state.frozenSource?.sourceClipId ?? state.clip.id,
            eventId: note.id,
            absoluteOccurrenceIndex: iteration.absoluteOccurrenceIndex,
            probabilityPercent: note.probability ?? 100,
        })
    );
    let clipEndBeat = state.clip.endBeat;
    if (iteration.frozenRepeat) {
        clipEndBeat = Math.min(state.clip.endBeat, iteration.frozenRepeat.endBeat);
    }
    let loopLengthBeats = state.loopLen;
    if (iteration.frozenRepeat) {
        loopLengthBeats = iteration.frozenRepeat.strideBeats;
    }
    let midiOffsetBeats = state.clip.midiOffsetBeats ?? 0;
    if (state.frozenSource) {
        midiOffsetBeats = 0;
    }
    let loopEnabled = state.clip.loopEnabled ?? false;
    if (state.frozenSource) {
        loopEnabled = false;
    }
    let eventsAreAbsolute: true | undefined;
    if (state.frozenSource) {
        eventsAreAbsolute = true;
    }
    const notes = input.projectMidiEvents({
        events: acceptedSourceNotes,
        clipId: state.frozenSource?.sourceClipId ?? state.clip.id,
        clipStartBeat: state.clip.startBeat,
        clipEndBeat,
        iterationStartBeat: iteration.iterationStartBeat,
        loopLengthBeats,
        midiOffsetBeats,
        loopEnabled,
        eventsAreAbsolute,
        loopOriginBeat: state.clip.loopOriginBeat,
        phase: 'complete',
    });
    return notes.map((note) =>
        projectClipNote({
            input,
            clip: state.clip,
            note,
            toasterPadIndex: state.toasterPadIndex,
            sourceTrack: state.sourceTrack,
        })
    );
}

function resolveOfflineTrackClipLoopState(state: OfflineTrackMidiPassState): OfflineTrackClipLoopState {
    // A frozen take repeats on its own grid; every other looping clip
    // passes on the seams its loop anchor laid down.
    let loopEnabled = state.clip.loopEnabled ?? false;
    if (state.frozenSource) {
        loopEnabled = false;
    }
    const loopPassGrid = resolveClipLoopPassGrid({
        startBeat: state.clip.startBeat,
        endBeat: state.clip.endBeat,
        loopOriginBeat: state.clip.loopOriginBeat,
        loopEnabled,
        loopLengthBeats: state.loopLen,
        iterationCount: state.maxIterations,
    });
    let frozenRepeats: ReturnType<typeof frozenMidiTakeRepeats> = [];
    if (state.frozenSource) {
        frozenRepeats = frozenMidiTakeRepeats(state.frozenSource, state.clip, state.clip.startBeat, state.clip.endBeat);
    }
    const firstIteration = frozenRepeats[0]?.absoluteOccurrenceIndex ?? 0;
    let lastIteration = loopPassGrid.passCount;
    if (state.frozenSource) {
        lastIteration = firstIteration + frozenRepeats.length;
    }
    return {
        ...state,
        loopPassGrid,
        frozenRepeats,
        firstIteration,
        passCount: Math.max(0, lastIteration - firstIteration),
    };
}

function* planOfflineTrackMidiPassIterations(
    input: PlanOfflineTrackMidiPassesInput,
    state: OfflineTrackClipLoopState
): Generator<ScheduledMidiNote[]> {
    for (let iter = state.firstIteration; iter < state.firstIteration + state.passCount; iter++) {
        // A frozen take counts its occurrences on its own grid, as live does.
        const absoluteOccurrenceIndex = state.sourceOccurrenceOffset + state.loopPassGrid.passesAheadOfAnchor + iter;
        const frozenRepeat = state.frozenRepeats[iter - state.firstIteration];
        if (state.frozenSource && !frozenRepeat) {
            throw new Error('Invalid frozen MIDI take repeat');
        }
        let iterationStartBeat = state.loopPassGrid.firstPassStartBeat + iter * state.loopLen;
        if (frozenRepeat) {
            iterationStartBeat = frozenRepeat.startBeat;
        }
        let frozenWindow: ReturnType<typeof projectFrozenMidiTakeWindow> | null = null;
        if (state.frozenSource) {
            frozenWindow = projectFrozenMidiTakeWindow({
                source: state.frozenSource,
                fragment: state.clip,
                recordingPassIndex: state.clip.midiTakeRecordingPassIndex,
                absoluteOccurrenceIndex: iter,
                fromBeat: state.clip.startBeat,
                toBeat: state.clip.endBeat,
            });
        }
        if (state.frozenSource && !frozenWindow) {
            throw new Error('Invalid frozen MIDI take window');
        }
        yield projectScheduledClipNotes(input, state, {
            frozenWindow,
            frozenRepeat,
            iterationStartBeat,
            absoluteOccurrenceIndex,
        });
    }
}

/**
 * Plans the scheduled note batches of one MIDI clip pass: source selection,
 * frozen and looping passes, MIDI FX and probability, and note projection.
 * The caller schedules the batches on the render clock; this owner writes no
 * node, voice or pending worklet event.
 */
export function planOfflineTrackMidiPasses(input: PlanOfflineTrackMidiPassesInput): OfflineTrackMidiPassPlan {
    const { clip, sourceTrack, target } = input;
    const clipVisualLength = clip.endBeat - clip.startBeat;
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
    // A clip with no note list plays no notes; its stored controllers still play.
    const frozenSource = clip.midiTakeSource;
    let sourceNotes: readonly SchedulerMidiNote[] = [];
    if (!frozenSource) {
        sourceNotes = selectMidiNotesForRecordingPass(
            input.midi.notesByClipId[clip.id] ?? [],
            clip.midiTakeRecordingPassIndex
        );
    }
    const hasYeast =
        target.hasYeastTransform || sourceTrack.devices.some((device) => isMidiTransformDevice(device.type));
    let skipped = target.isToasterChild;
    if (hasYeast && input.processYeastMidi) {
        skipped = true;
    }
    const state: OfflineTrackMidiPassState = {
        clip,
        sourceTrack,
        toasterPadIndex: input.toasterPadIndex,
        frozenSource,
        sourceNotes,
        loopLen,
        maxIterations,
        sourceOccurrenceOffset,
    };
    const loopState = resolveOfflineTrackClipLoopState(state);
    return {
        skipped,
        passCount: loopState.passCount,
        passes: planOfflineTrackMidiPassIterations(input, loopState),
    };
}
