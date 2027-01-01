import { inject } from '#/infra/di/inject';
import { readAudioEngine } from '#/modules/AudioEngine/useCases';
import { PITCH_BEND_CENTER } from '#/utils/midiData';
import { resolveDisabledMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { MPE_FIRST_MEMBER_CHANNEL } from '../../models/MidiControllerState';
import { type ActiveNoteData } from '../../models/WebMidiTypes';
import { getMpeEnabled } from '../../repositories/webMidi/getMpeEnabled';
import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';
import { setMemberExpression } from '../../repositories/webMidi/memberExpressionState';
import { pendingMemberAdmission } from '../../repositories/webMidi/pendingMemberAdmission';
import { activeNotes, channelToNote } from '../../repositories/webMidi/state';

import { applyHeldNoteExpression } from './applyHeldNoteExpression';
import { forwardLiveChannelMessageToHostedSink } from './forwardLiveChannelMessageToHostedSink';
import { isRoutedLiveInputWithheld } from './isRoutedLiveInputWithheld';
import { midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { recordChannelEvent } from './recordChannelEvent';
import { recordHeldNoteExpression } from './recordHeldNoteExpression';
import { resolveBendRangeSemitones } from './resolveBendRangeSemitones';
import { resolveInputDispatchFrame } from './resolveInputDispatchFrame';
import { resolveInputEventTime, type AdmittedPitchBend, type CapturedInputEventTime } from './resolveInputEventTime';
import { resolveInstrumentTrack } from './resolveInstrumentTrack';

const CENTS_PER_SEMITONE = 100;

function readAdmittedPitchBend(timeStamp: number | CapturedInputEventTime | undefined): AdmittedPitchBend | undefined {
    if (typeof timeStamp === 'object') {
        return timeStamp.admittedPitchBend;
    }
    return undefined;
}

function readPitchBendRange(admitted: AdmittedPitchBend | undefined, channel: number, mpeEnabled: boolean): number {
    if (admitted) {
        return admitted.bendRangeSemitones;
    }
    return resolveBendRangeSemitones({ channel, mpeEnabled });
}

function dispatchOscillatorBend(
    noteData: ActiveNoteData,
    bendCents: number,
    baseDetune: number,
    dispatchTime: number
): void {
    if (noteData.monitoredSynthVoice) {
        noteData.monitoredSynthVoice.setPitchBend(bendCents, dispatchTime);
    } else if (noteData.osc) {
        noteData.osc.detune.setTargetAtTime(baseDetune + bendCents, dispatchTime, 0.003);
    }
}

function resolvePitchBendRoute(
    deps: {
        getTrackStoreState: () => Parameters<typeof resolveInstrumentTrack>[0];
        getSynthParamsForTrack: (trackId: string) => { detune: number };
    },
    targetTrackId: string | null
): { aborted: true } | { aborted: false; baseDetune: number } {
    if (!targetTrackId) {
        return { aborted: false, baseDetune: 0 };
    }
    const trackState = deps.getTrackStoreState();
    const targetTrack = trackState?.tracks.find((track) => track.id === targetTrackId);
    const resolvedInstrument = resolveInstrumentTrack(trackState, targetTrackId);
    if (targetTrack && resolvedInstrument === null) {
        if (!trackState || !resolveDisabledMidiOutputDestinationTrack(trackState.tracks, targetTrack)) {
            return { aborted: true };
        }
        return { aborted: false, baseDetune: 0 };
    }
    const instrumentTrackId = resolvedInstrument ? resolvedInstrument.instrumentTrack.id : targetTrackId;
    return { aborted: false, baseDetune: deps.getSynthParamsForTrack(instrumentTrackId).detune };
}

export const handleWebMidiPitchBend = inject(midiMessageHandlerDependencies)(
    (deps) =>
        function handleWebMidiPitchBend(
            channel: number,
            lsb: number,
            msb: number,
            timeStamp?: number | CapturedInputEventTime
        ): void {
            // Expression now shares the note events' serial tail (audit MD-3),
            // so it can be voiced a turn or more after it arrived. Addressing
            // its own arrival frame keeps it landing where it was performed.
            const eventTime = resolveInputEventTime({ timeStamp });
            const dispatchFrame = resolveInputDispatchFrame({ eventTime });
            const dispatchTime = dispatchFrame / readAudioEngine().context.sampleRate;
            const rawBend = (msb << 7) | lsb;
            const bendValue = rawBend - PITCH_BEND_CENTER;
            // MIDI thru to a hosted instrument, the raw 14-bit wheel position,
            // whether or not MPE then routes the bend to a note.
            forwardLiveChannelMessageToHostedSink(deps, { channel, message: { kind: 'pitch-bend', value: rawBend } });
            const mpeEnabled = getMpeEnabled();
            const admitted = readAdmittedPitchBend(timeStamp);
            // The range used to be two hard-coded constants here (±2 and ±48),
            // restated a third time in cents for the fallback oscillator. It is
            // now resolved once from whatever the controller declared through
            // RPN 0 (audit MD-8), and that one number feeds both the engine
            // expression surface and the oscillator detune.
            const bendRangeSemitones = readPitchBendRange(admitted, channel, mpeEnabled);
            const bendCents = (bendValue / PITCH_BEND_CENTER) * bendRangeSemitones * CENTS_PER_SEMITONE;
            const targetTrackId = getTargetTrackId();
            const routedInputWithheld = isRoutedLiveInputWithheld(deps.getTrackStoreState(), targetTrackId);
            const pitchBendRoute = resolvePitchBendRoute(deps, targetTrackId);
            if (pitchBendRoute.aborted) {
                return;
            }
            const { baseDetune } = pitchBendRoute;

            if (mpeEnabled && channel >= MPE_FIRST_MEMBER_CHANNEL) {
                setMemberExpression(channel, { pitchBend: bendValue });
                pendingMemberAdmission.record(channel, {
                    dimension: 'pitchBend',
                    value: bendValue,
                    eventTime,
                    bendRangeSemitones,
                });
                const noteForChannel = channelToNote.get(channel);
                if (noteForChannel === undefined) {
                    return;
                }
                const noteData = activeNotes.get(noteForChannel);
                if (!noteData) {
                    return;
                }
                recordHeldNoteExpression(noteData, {
                    dimension: 'pitchBend',
                    value: bendValue,
                    eventTime,
                    bendRangeSemitones,
                });
                noteData.pitchBend = bendValue;
                // The wire delta alone has no depth. Capture the range it was
                // performed against so recording can persist it and playback
                // can sound the bend the player heard (audit MD-8).
                noteData.pitchBendRangeSemitones = bendRangeSemitones;
                noteData.channelPitchBend = undefined;
                // Reach the instrument voice through the one expression surface
                // the scheduled path also uses (audit MD-2).
                if (!routedInputWithheld) {
                    applyHeldNoteExpression(noteData, dispatchFrame);
                    dispatchOscillatorBend(noteData, bendCents, baseDetune, dispatchTime);
                }
                return;
            }

            // A bend on a non-member channel moves the whole channel, so it is a
            // channel event of the take. Member-channel bend is per-note data,
            // recorded on the note it bends. Outside MPE the row is scoped to its
            // channel, as the loop below voices it; the zone master's is not.
            if (!admitted) {
                recordChannelEvent(deps, {
                    trackId: targetTrackId,
                    channel,
                    event: { kind: 'pitchBend', value: bendValue, channelScoped: !mpeEnabled },
                    timeStamp,
                });
            }

            for (const noteData of activeNotes.values()) {
                // Outside MPE the bend moves only the notes on its own channel.
                // With MPE on, a non-member bend is the zone master's and keeps
                // its zone-wide reach over every member channel's note.
                if (!mpeEnabled && noteData.channel !== channel) {
                    continue;
                }
                // A channel bend is not MPE per-note data, but it reaches the instrument
                // through the same surface — applied at the arriving channel's own
                // range rather than the MPE member range.
                // It is deliberately *not* written back onto `noteData.pitchBend`:
                // only MPE member-channel bend is per-note data worth recording.
                noteData.channelPitchBend = { pitchBend: bendValue, bendRangeSemitones };
                if (!routedInputWithheld) {
                    applyHeldNoteExpression(noteData, dispatchFrame);
                    dispatchOscillatorBend(noteData, bendCents, baseDetune, dispatchTime);
                }
            }
        }
);
