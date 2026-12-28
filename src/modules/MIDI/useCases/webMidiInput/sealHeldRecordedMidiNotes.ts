import { inject } from '#/infra/di/inject';
import { type RecordingMidiAdmission } from '#/modules/Arrangement/stores';
import { AudioEngineToken } from '#/modules/AudioEngine/useCases';
import { readBeatAtSamples } from '#/modules/Transport/stores';

import { activeNotes } from '../../repositories/webMidi/state';
import { appendRecordedMidiNote } from '../appendRecordedMidiNote';
import { createMidiNote } from '../createMidiNote';
import { bufferHeldOverdubMidiNote } from '../recordedControllerTake/bufferHeldOverdubMidiNote';

import { createRecordedAdmittedMidiNote } from './createRecordedAdmittedMidiNote';
import { hasRecordedNoteExpression } from './hasRecordedNoteExpression';
import { midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { recordingMidiAdmissionPort } from './recordingMidiAdmissionPort';
import { resolveRecordingPlacement } from './resolveRecordingPlacement';
import { withRecordedNoteExpression } from './withRecordedNoteExpression';

type SealHeldRecordedMidiNotesInput = {
    clipId: string;
    trackId: string;
    endAudioTime?: number;
    admissions?: readonly RecordingMidiAdmission[];
    endSourceBeat?: number;
    exclusiveEndSourceBeat?: number;
    /** Per-admission Stop ends at the overdub placement's own coordinate. */
    placementEnds?: ReadonlyMap<string, { endSourceBeat: number; exclusiveEndSourceBeat?: number }>;
    landing?: 'take-commit' | 'overdub-pass';
};

type SealHeldRecordedContext = {
    clipId: string;
    trackId: string;
    stoppedAt: number;
    admissions: readonly RecordingMidiAdmission[];
    endSourceBeat?: number;
    exclusiveEndSourceBeat?: number;
    placementEnds?: ReadonlyMap<string, { endSourceBeat: number; exclusiveEndSourceBeat?: number }>;
    landing: 'take-commit' | 'overdub-pass';
};

function landHeldRecordedNote(
    context: SealHeldRecordedContext,
    note: Parameters<typeof appendRecordedMidiNote>[0]['note']
): void {
    if (context.landing === 'overdub-pass') {
        bufferHeldOverdubMidiNote({ clipId: context.clipId, note });
    } else {
        appendRecordedMidiNote({ clipId: context.clipId, note });
    }
}

function sealHeldAdmittedNotes(context: SealHeldRecordedContext): void {
    for (const admitted of context.admissions) {
        if (
            admitted.clipId !== context.clipId ||
            admitted.trackId !== context.trackId ||
            admitted.onsetAudioTime >= context.stoppedAt
        ) {
            continue;
        }
        const placementEnd = context.placementEnds?.get(admitted.id);
        const note = createRecordedAdmittedMidiNote(
            admitted,
            context.stoppedAt,
            placementEnd?.endSourceBeat ?? context.endSourceBeat,
            placementEnd ? placementEnd.exclusiveEndSourceBeat : context.exclusiveEndSourceBeat
        );
        if (note) {
            landHeldRecordedNote(context, note);
        }
    }
}

function sealHeldActiveNotes(context: SealHeldRecordedContext): void {
    for (const held of activeNotes.values()) {
        if (
            held.recordingExcluded ||
            held.trackId !== context.trackId ||
            held.recordingClipId !== context.clipId ||
            held.startTime >= context.stoppedAt
        ) {
            continue;
        }
        if (context.admissions.some((admitted) => admitted.id === held.recordingAdmissionId)) {
            continue;
        }
        const placement = resolveRecordingPlacement(midiMessageHandlerDependencies, {
            trackId: context.trackId,
            admittedBeat: held.startBeat,
        });
        if (
            !placement ||
            placement.clipId !== context.clipId ||
            recordingMidiAdmissionPort.isRecordingMidiInputExcluded(held.startTime, context.trackId, placement.clipId)
        ) {
            continue;
        }
        const durationSeconds = context.stoppedAt - held.startTime;
        const secondsToBeats = (seconds: number): number => {
            if (placement.flatTimeline) {
                return (seconds * placement.defaultTempo) / 60;
            }
            return (
                readBeatAtSamples({ samples: placement.originSeconds + seconds, sampleRate: 1 }) -
                placement.latencyAdjustedBeat
            );
        };
        const note = {
            ...createMidiNote(
                held.note,
                placement.clipBeat,
                Math.max(secondsToBeats(durationSeconds), 0.0625),
                held.velocity ?? 100
            ),
            channel: held.channel,
        };
        landHeldRecordedNote(
            context,
            hasRecordedNoteExpression(held) ? withRecordedNoteExpression(note, held, secondsToBeats) : note
        );
    }
}

/**
 * Close registered held keys inside the recording's existing Stop commit.
 */
export const sealHeldRecordedMidiNotes = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function sealHeldRecordedMidiNotes({
            clipId,
            trackId,
            endAudioTime,
            admissions = [],
            endSourceBeat,
            exclusiveEndSourceBeat,
            placementEnds,
            landing = 'take-commit',
        }: SealHeldRecordedMidiNotesInput): void {
            const context: SealHeldRecordedContext = {
                clipId,
                trackId,
                stoppedAt: endAudioTime ?? audioEngine.context.currentTime,
                admissions,
                endSourceBeat,
                exclusiveEndSourceBeat,
                placementEnds,
                landing,
            };
            sealHeldAdmittedNotes(context);
            sealHeldActiveNotes(context);
        }
);
