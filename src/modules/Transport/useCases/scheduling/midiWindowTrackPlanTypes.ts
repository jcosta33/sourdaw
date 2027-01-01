import { type startNoteExpression } from '#/modules/AudioEngine/useCases';
import { type MidiStoreState, type frozenMidiTakeRepeats } from '#/modules/MIDI/stores';
import { type projectChannelBend } from '#/modules/MIDI/useCases';
import { type resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';

import { type TransportState } from '../../models/TransportState';
import { type getScheduledIterationRange } from '../../services/midiSchedulerWindowGeometry';
import { type TempoChange } from '../../stores/tempoMapStore';

import { type MidiNoteExpressionWindow, type ScheduledMpeParams } from './createMidiNoteExpressionWindow';
import { type MidiWindowClock } from './createMidiWindowClock';
import { type ScheduledMidiNote } from './getScheduledMidiNoteIndex';
import { type LiveYeastNote } from './liveYeastNoteContract';
import {
    type DrumKitDef,
    type FactoryDrumKit,
    type MidiNoteRoute,
    type SchedulerTrack,
    type SchedulerTrackDevice,
    type SynthParams,
    type ToasterRoute,
    type WorkletSynthRoute,
} from './resolveMidiTrackPlayback';
import { type resolveMidiWindowClips } from './resolveMidiWindowClips';
import { type trackMidiFxWindow } from './trackMidiFxPassCache';

export type MidiWindowClip = ReturnType<typeof resolveMidiWindowClips>[number];
export type LoopPassGrid = ReturnType<typeof resolveClipLoopPassGrid>;
export type FrozenRepeat = ReturnType<typeof frozenMidiTakeRepeats>[number];
export type ScheduledIterationRange = ReturnType<typeof getScheduledIterationRange>;
export type ChannelBendMoves = ReturnType<typeof projectChannelBend>;

export type PlannerNote = LiveYeastNote & Pick<ScheduledMidiNote, 'expression'> & { recordedOwnBendBeat?: number };
export type ProjectedNote = LiveYeastNote & { beatsIntoNote?: number };

export type MidiWindowTrackPlannerInput = {
    track: SchedulerTrack;
    instrumentTrack: SchedulerTrack;
    midiState: MidiStoreState;
    changes: readonly TempoChange[];
    transport: TransportState;
    fromBeat: number;
    toBeat: number;
    eventSchedulingAnchor: number | undefined;
    rawSegmentFloorBeat: number;
    clockFloorBeat: number;
    clock: MidiWindowClock;
    midiFxWindow: ReturnType<typeof trackMidiFxWindow>;
    route: MidiNoteRoute;
    hasYeastTransform: boolean;
    liveYeastNotesByRoute: ReadonlyMap<string, LiveYeastNote[]>;
    trackScopedYeastNoteIds: ReadonlySet<string>;
    readChannelBend: () => ChannelBendMoves;
    resolveScheduledMpeParams: MidiNoteExpressionWindow['resolveScheduledMpeParams'];
};

export type MidiProjectedNoteAdmission = {
    note: PlannerNote;
    isTrackScopedYeastNote: boolean;
    projectedNote: ProjectedNote;
    unswungStartBeat: number;
    swingOffsetBeats: number;
    noteStartBeat: number;
};

export type PlannedNoteBase = {
    noteId: string;
    pitch: number;
    velocity: number;
    noteStartBeat: number;
    noteEndBeat: number;
    time: number;
    duration: number;
    durationSamples: number;
    sampleFrame: number;
    endSampleFrame: number;
    noteGain: number;
};

export type PlannedToasterNote = PlannedNoteBase & { family: 'toaster'; toaster: ToasterRoute };
export type PlannedDrumKitDefNote = PlannedNoteBase & {
    family: 'drumKitDef';
    kitDef: DrumKitDef;
    drumKitGain: number;
};
export type PlannedDrumKitNote = PlannedNoteBase & {
    family: 'drumKit';
    kit: FactoryDrumKit;
    drumKitGain: number;
};
export type PlannedWorkletSynthNote = PlannedNoteBase & {
    family: 'workletSynth';
    worklet: WorkletSynthRoute;
    receiverId: string | undefined;
    scaledVelocity: number;
    noteChannel: number;
    articulationId: number | null;
    mpe: ScheduledMpeParams | undefined;
    startExpression: ReturnType<typeof startNoteExpression> | undefined;
    followsChannelBend: boolean;
};
export type PlannedFaustNote = PlannedNoteBase & {
    family: 'faust';
    faustDevice: SchedulerTrackDevice;
    voicesNote: boolean;
};
export type PlannedBuiltinNote = PlannedNoteBase & {
    family: 'builtin';
    mpe: ScheduledMpeParams | undefined;
    synthParams: SynthParams;
};

export type PlannedMidiNote =
    | PlannedToasterNote
    | PlannedDrumKitDefNote
    | PlannedDrumKitNote
    | PlannedWorkletSynthNote
    | PlannedFaustNote
    | PlannedBuiltinNote;

export type PlannedMidiCandidate = {
    projectedNotes: readonly ProjectedNote[];
    admitProjected(projectedNote: ProjectedNote): MidiProjectedNoteAdmission | null;
    planAdmitted(admission: MidiProjectedNoteAdmission): PlannedMidiNote | null;
};

export type PlannedMidiIteration = {
    notes: readonly PlannerNote[];
    planCandidate(note: PlannerNote): PlannedMidiCandidate | null;
};

export type PlannedMidiClip = {
    startIndex: number;
    endIndex: number;
    planIteration(iteration: number): PlannedMidiIteration;
};

export type MidiWindowTrackPlanner = {
    planClip(clip: MidiWindowClip): PlannedMidiClip;
};

export type ClipPlanData = {
    clip: MidiWindowClip;
    frozenSource: MidiWindowClip['midiTakeSource'];
    notes: readonly ScheduledMidiNote[];
    clipMidiOffset: number;
    loopLen: number;
    loopPassGrid: LoopPassGrid;
    frozenRepeats: readonly FrozenRepeat[];
    firstFrozenRepeatIndex: number;
    scheduledIterationRange: ScheduledIterationRange;
    sourceOccurrenceOffset: number;
    compensation: number;
    sr: number;
    accumulatedSamples: number;
    clockFloorFrame: number;
};

export type IterationState = {
    iter: number;
    absoluteOccurrenceIndex: number;
    frozenRepeat: FrozenRepeat | undefined;
    iterationStart: number;
    yeastRouteId: string;
    notesAreAbsolute: boolean;
};

export type CandidateState = {
    note: PlannerNote;
    isTrackScopedYeastNote: boolean;
    admittedOnOwnedBeat: boolean;
};

export type PlannedTiming = {
    pitch: number;
    noteEndBeat: number;
    time: number;
    duration: number;
    durationSamples: number;
    sampleFrame: number;
    endSampleFrame: number;
    noteGain: number;
};

export type WorkletEmissionPlan = {
    scaledVelocity: number;
    noteChannel: number;
    articulationId: number | null;
    mpe: ScheduledMpeParams | undefined;
    startExpression: ReturnType<typeof startNoteExpression> | undefined;
    followsChannelBend: boolean;
};
