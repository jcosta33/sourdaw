import { inject } from '#/infra/di/inject';
import { type RecordingMidiAdmission } from '#/modules/Arrangement/stores';
import { AudioEngineToken } from '#/modules/AudioEngine/useCases';
import { readBeatAtSamples } from '#/modules/Transport/stores';

import { getMpeEnabled } from '../../repositories/webMidi/getMpeEnabled';
import { activeNotes } from '../../repositories/webMidi/state';
import { appendRecordedMidiNote } from '../appendRecordedMidiNote';
import { createMidiNote } from '../createMidiNote';
import { bufferHeldOverdubMidiNote } from '../recordedControllerTake/bufferHeldOverdubMidiNote';

import { createRecordedAdmittedMidiNote } from './createRecordedAdmittedMidiNote';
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

/** Close registered held keys inside the recording's existing Stop commit. */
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
            const stoppedAt = endAudioTime ?? audioEngine.context.currentTime;
            const landHeldNote = (note: Parameters<typeof appendRecordedMidiNote>[0]['note']): void => {
                if (landing === 'overdub-pass') {
                    bufferHeldOverdubMidiNote({ clipId, note });
                } else {
                    appendRecordedMidiNote({ clipId, note });
                }
            };
            for (const admitted of admissions) {
                if (
                    admitted.clipId !== clipId ||
                    admitted.trackId !== trackId ||
                    admitted.onsetAudioTime >= stoppedAt
                ) {
                    continue;
                }
                const placementEnd = placementEnds?.get(admitted.id);
                const note = createRecordedAdmittedMidiNote(
                    admitted,
                    stoppedAt,
                    placementEnd?.endSourceBeat ?? endSourceBeat,
                    placementEnd ? placementEnd.exclusiveEndSourceBeat : exclusiveEndSourceBeat
                );
                if (note) {
                    landHeldNote(note);
                }
            }
            for (const held of activeNotes.values()) {
                if (
                    held.recordingExcluded ||
                    held.trackId !== trackId ||
                    held.recordingClipId !== clipId ||
                    held.startTime >= stoppedAt
                ) {
                    continue;
                }
                if (admissions.some((admitted) => admitted.id === held.recordingAdmissionId)) {
                    continue;
                }
                const placement = resolveRecordingPlacement(midiMessageHandlerDependencies, {
                    trackId,
                    admittedBeat: held.startBeat,
                });
                if (
                    !placement ||
                    placement.clipId !== clipId ||
                    recordingMidiAdmissionPort.isRecordingMidiInputExcluded(held.startTime, trackId, placement.clipId)
                ) {
                    continue;
                }
                const durationSeconds = stoppedAt - held.startTime;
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
                landHeldNote(getMpeEnabled() ? withRecordedNoteExpression(note, held, secondsToBeats) : note);
            }
        }
);
