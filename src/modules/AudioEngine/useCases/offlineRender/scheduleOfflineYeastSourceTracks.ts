import { type Track } from '#/modules/Arrangement/stores';
import {
    frozenMidiTakeRepeats,
    type MidiStoreState,
    projectFrozenMidiTakeWindow,
    selectMidiNotesForRecordingPass,
} from '#/modules/MIDI/stores';
import { type TempoMapStoreState } from '#/modules/Transport/stores';
import { isBeatInEnabledClipLoopWindow, resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { applyTrackMidiFx } from '#/utils/trackMidiFx/applyTrackMidiFx';

import {
    type OfflineMidiEventProjector,
    type OfflineMidiProbabilitySelector,
} from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { type OfflinePpqEndpointProjector } from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { type OfflineYeastMidiProcessor } from '../../repositories/offlineScheduler/offlineYeastMidiProcessorState';
import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';

import { getSourceOccurrenceOffset } from './getSourceOccurrenceOffset';
import { projectOfflineYeastTrackNotes } from './projectOfflineYeastTrackNotes';
import { type ResolvedClip } from './resolveTrackClipsWithComping';
import { type ScheduledMidiNote } from './types';

type OfflineTrackClipPass = {
    clip: ResolvedClip;
    padIndex: number;
    sourceTrack: Track;
};

type YeastIteration = Parameters<typeof projectOfflineYeastTrackNotes>[0]['iterations'][number];
type SourceNotes = readonly NonNullable<MidiStoreState>['notesByClipId'][string][number][];

type YeastClipPassContext = {
    loopLength: number;
    loopPassGrid: ReturnType<typeof resolveClipLoopPassGrid>;
    sourceOccurrenceOffset: number;
    frozenRepeats: ReturnType<typeof frozenMidiTakeRepeats>;
    firstIteration: number;
    iterationCount: number;
    loopEnabled: boolean;
    midiOffsetBeats: number;
    sourceNotes: SourceNotes;
};

type YeastPassIterationInput = {
    clip: ResolvedClip;
    padIndex: number;
    track: Track;
    midi: NonNullable<MidiStoreState>;
    context: YeastClipPassContext;
    iteration: number;
    absoluteOccurrenceIndex: number;
    selectMidiEventProbability: OfflineMidiProbabilitySelector;
};

type ScheduleOfflineYeastSourceTracksInput = {
    clipsToProcess: readonly OfflineTrackClipPass[];
    midi: NonNullable<MidiStoreState>;
    processYeastMidi: OfflineYeastMidiProcessor | null;
    isToasterChild: boolean;
    destinationTrackId: string;
    destinationHasYeast: boolean;
    checkCallerAbort: () => void;
    regionStartBeat: number;
    regionStartSec: number;
    durationSeconds: number;
    regionBoundSeconds: number;
    defaultTempo: number;
    changes: TempoMapStoreState['changes'];
    sampleRate: number;
    selectMidiEventProbability: OfflineMidiProbabilitySelector;
    projectMidiEvents: OfflineMidiEventProjector;
    projectPpqEndpoints: OfflinePpqEndpointProjector;
    projectPitch: (input: {
        pitch: number;
        referenceBeat: number;
        targetBeat: number;
        followChordTrack?: boolean;
    }) => number;
    projectNoteEndpoints: (
        startBeat: number,
        endBeat: number,
        toasterPadIndex: number
    ) => ReturnType<OfflinePpqEndpointProjector>;
    scheduleMidiNoteBatch: (notes: readonly ScheduledMidiNote[]) => Promise<void>;
};

function selectClipSourceNotes(clip: ResolvedClip, midi: NonNullable<MidiStoreState>): SourceNotes {
    if (clip.midiTakeSource) {
        return [];
    }
    return selectMidiNotesForRecordingPass(midi.notesByClipId[clip.id] ?? [], clip.midiTakeRecordingPassIndex);
}

/** A frozen take repeats on its own grid; every other looping clip passes on the seams its loop anchor laid down. */
function createYeastClipPassContext(input: { clip: ResolvedClip; sourceNotes: SourceNotes }): YeastClipPassContext {
    const { clip, sourceNotes } = input;
    const loopEnabled = clip.loopEnabled ?? false;
    const clipVisualLength = clip.endBeat - clip.startBeat;
    const loopProjection = projectClipLoopExpansion({
        clipDurationBeats: clipVisualLength,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled,
    });
    const loopLength = loopProjection.loopLengthBeats;
    const loopPassGrid = resolveClipLoopPassGrid({
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled: !clip.midiTakeSource && loopEnabled,
        loopLengthBeats: loopLength,
        iterationCount: loopProjection.iterationCount,
    });
    const sourceOccurrenceOffset =
        getSourceOccurrenceOffset({
            sourceStartBeat: clip.sourceStartBeat,
            segmentStartBeat: clip.startBeat,
            loopLength,
            loopEnabled,
        }) + loopPassGrid.passesAheadOfAnchor;
    let frozenRepeats: ReturnType<typeof frozenMidiTakeRepeats> = [];
    if (clip.midiTakeSource) {
        frozenRepeats = frozenMidiTakeRepeats(clip.midiTakeSource, clip, clip.startBeat, clip.endBeat);
    }
    const firstIteration = frozenRepeats[0]?.absoluteOccurrenceIndex ?? 0;
    let iterationCount = loopPassGrid.passCount;
    if (clip.midiTakeSource) {
        iterationCount = firstIteration + frozenRepeats.length;
    }
    return {
        loopLength,
        loopPassGrid,
        sourceOccurrenceOffset,
        frozenRepeats,
        firstIteration,
        iterationCount,
        loopEnabled,
        midiOffsetBeats: clip.midiOffsetBeats ?? 0,
        sourceNotes,
    };
}

function buildFrozenYeastIteration(input: YeastPassIterationInput): YeastIteration {
    const { clip, padIndex, track, midi, context, iteration, absoluteOccurrenceIndex } = input;
    const frozenSource = clip.midiTakeSource;
    if (!frozenSource) {
        throw new Error('Invalid frozen MIDI take source');
    }
    const frozenRepeat = context.frozenRepeats[iteration - context.firstIteration];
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
    const fxNotes = applyTrackMidiFx({
        midiFx: track.midiFx,
        notes: window.notes,
        clip,
        projectProbabilitySeed: midi.probabilitySeed,
        absoluteOccurrenceIndex,
        selectProbability: input.selectMidiEventProbability,
    });
    const acceptedNotes = fxNotes.filter((note) =>
        input.selectMidiEventProbability({
            projectProbabilitySeed: midi.probabilitySeed,
            clipId: frozenSource.sourceClipId,
            eventId: note.id,
            absoluteOccurrenceIndex,
            probabilityPercent: note.probability ?? 100,
        })
    );
    return {
        sourceNotes: acceptedNotes.map((note) => ({ ...note, startBeat: note.startBeat - passStart })),
        clipId: frozenSource.sourceClipId,
        clipStartBeat: clip.startBeat,
        clipEndBeat: Math.min(clip.endBeat, passEnd),
        iterationStartBeat: passStart,
        loopLengthBeats: frozenRepeat.strideBeats,
        midiOffsetBeats: 0,
        loopEnabled: false,
        toasterPadIndex: padIndex,
        clipGain: clip.gain,
    };
}

function buildClipPassYeastIteration(input: YeastPassIterationInput): YeastIteration {
    const { clip, padIndex, track, midi, context, absoluteOccurrenceIndex } = input;
    const fxNotes = applyTrackMidiFx({
        midiFx: track.midiFx,
        notes: context.sourceNotes,
        clip,
        projectProbabilitySeed: midi.probabilitySeed,
        absoluteOccurrenceIndex,
        selectProbability: input.selectMidiEventProbability,
    });
    const acceptedNotes = fxNotes.filter(
        (note) =>
            isBeatInEnabledClipLoopWindow({
                relativeBeat: note.startBeat - context.midiOffsetBeats,
                startBeat: clip.startBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopLengthBeats: context.loopLength,
                loopEnabled: context.loopEnabled,
            }) &&
            input.selectMidiEventProbability({
                projectProbabilitySeed: midi.probabilitySeed,
                clipId: clip.id,
                eventId: note.id,
                absoluteOccurrenceIndex,
                probabilityPercent: note.probability ?? 100,
            })
    );
    return {
        // #5198 — the loop window owns membership on the row's stored figure before the rack ever sees it.
        sourceNotes: acceptedNotes,
        clipId: clip.id,
        clipStartBeat: clip.startBeat,
        clipEndBeat: clip.endBeat,
        iterationStartBeat: context.loopPassGrid.firstPassStartBeat + input.iteration * context.loopLength,
        loopLengthBeats: context.loopLength,
        midiOffsetBeats: context.midiOffsetBeats,
        loopEnabled: context.loopEnabled,
        loopOriginBeat: clip.loopOriginBeat,
        toasterPadIndex: padIndex,
        clipGain: clip.gain,
    };
}

function buildYeastSourceTrackIterations(input: {
    yeastSourceTrack: Track;
    clipsToProcess: readonly OfflineTrackClipPass[];
    midi: NonNullable<MidiStoreState>;
    regionStartBeat: number;
    checkCallerAbort: () => void;
    selectMidiEventProbability: OfflineMidiProbabilitySelector;
}): YeastIteration[] {
    const { yeastSourceTrack, clipsToProcess, midi, regionStartBeat, checkCallerAbort } = input;
    const iterations: YeastIteration[] = [];
    for (const { clip, padIndex, sourceTrack } of clipsToProcess) {
        if (sourceTrack.id !== yeastSourceTrack.id) {
            continue;
        }
        if (clip.type !== 'midi' || clip.muted || clip.endBeat <= regionStartBeat) {
            continue;
        }
        const clipVisualLength = clip.endBeat - clip.startBeat;
        if (clipVisualLength <= 0) {
            continue;
        }
        const context = createYeastClipPassContext({ clip, sourceNotes: selectClipSourceNotes(clip, midi) });
        for (let iteration = context.firstIteration; iteration < context.iterationCount; iteration++) {
            checkCallerAbort();
            // A frozen take counts its occurrences on its own grid, as live does.
            const absoluteOccurrenceIndex = context.sourceOccurrenceOffset + iteration;
            const passInput: YeastPassIterationInput = {
                clip,
                padIndex,
                track: yeastSourceTrack,
                midi,
                context,
                iteration,
                absoluteOccurrenceIndex,
                selectMidiEventProbability: input.selectMidiEventProbability,
            };
            if (clip.midiTakeSource) {
                iterations.push(buildFrozenYeastIteration(passInput));
                continue;
            }
            iterations.push(buildClipPassYeastIteration(passInput));
        }
    }
    return iterations;
}

function collectYeastSourceTracks(
    clipsToProcess: readonly OfflineTrackClipPass[],
    destinationHasYeast: boolean
): Map<string, Track> {
    const yeastSourceTracks = new Map<string, Track>();
    for (const { sourceTrack } of clipsToProcess) {
        if (
            sourceTrack.kind === 'midi' &&
            (destinationHasYeast || sourceTrack.devices.some((device) => isMidiTransformDevice(device.type)))
        ) {
            yeastSourceTracks.set(sourceTrack.id, sourceTrack);
        }
    }
    return yeastSourceTracks;
}

/** Projects stored MIDI on Yeast-routed source tracks through their rack and hands the notes to the batch scheduler. */
export async function scheduleOfflineYeastSourceTracks({
    clipsToProcess,
    midi,
    processYeastMidi,
    isToasterChild,
    destinationTrackId,
    destinationHasYeast,
    checkCallerAbort,
    regionStartBeat,
    regionStartSec,
    durationSeconds,
    regionBoundSeconds,
    defaultTempo,
    changes,
    sampleRate,
    selectMidiEventProbability,
    projectMidiEvents,
    projectPpqEndpoints,
    projectPitch,
    projectNoteEndpoints,
    scheduleMidiNoteBatch,
}: ScheduleOfflineYeastSourceTracksInput): Promise<void> {
    if (!processYeastMidi || isToasterChild) {
        return;
    }
    const yeastSourceTracks = collectYeastSourceTracks(clipsToProcess, destinationHasYeast);
    for (const yeastSourceTrack of yeastSourceTracks.values()) {
        checkCallerAbort();
        const iterations = buildYeastSourceTrackIterations({
            yeastSourceTrack,
            clipsToProcess,
            midi,
            regionStartBeat,
            checkCallerAbort,
            selectMidiEventProbability,
        });
        if (iterations.length === 0) {
            continue;
        }
        let yeastTrackId = destinationTrackId;
        if (yeastSourceTrack.devices.some((device) => isMidiTransformDevice(device.type))) {
            yeastTrackId = yeastSourceTrack.id;
        }
        const scheduledNotes = projectOfflineYeastTrackNotes({
            trackId: yeastTrackId,
            iterations,
            sampleRate,
            blockStartSamples: Math.floor(regionStartSec * sampleRate),
            blockEndSamples: Math.ceil((regionStartSec + Math.min(regionBoundSeconds, durationSeconds)) * sampleRate),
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
