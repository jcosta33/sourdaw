import { inject } from '#/infra/di/inject';
import { applyNoteExpression, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { PITCH_BEND_CENTER } from '#/utils/midiData';
import { resolveDisabledMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { MPE_FIRST_MEMBER_CHANNEL } from '../../models/MidiControllerState';
import { getMpeEnabled } from '../../repositories/webMidi/getMpeEnabled';
import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';
import { setMemberExpression } from '../../repositories/webMidi/memberExpressionState';
import { pendingMemberAdmission } from '../../repositories/webMidi/pendingMemberAdmission';
import { activeNotes, channelToNote } from '../../repositories/webMidi/state';

import { forwardLiveChannelMessageToHostedSink } from './forwardLiveChannelMessageToHostedSink';
import { isRoutedLiveInputWithheld } from './isRoutedLiveInputWithheld';
import { midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { recordChannelEvent } from './recordChannelEvent';
import { recordHeldNoteExpression } from './recordHeldNoteExpression';
import { resolveBendRangeSemitones } from './resolveBendRangeSemitones';
import { resolveInputDispatchFrame } from './resolveInputDispatchFrame';
import { resolveInputEventTime, type CapturedInputEventTime } from './resolveInputEventTime';
import { resolveInstrumentTrack } from './resolveInstrumentTrack';

import type { ActiveNoteData } from '../../models/WebMidiTypes';

const CENTS_PER_SEMITONE = 100;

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

type PitchBendNoteExpression = {
    readonly pitchBend: number;
    readonly bendRangeSemitones: number;
    readonly sampleFrame: number;
    readonly baseDetune: number;
    readonly bendCents: number;
    readonly dispatchTime: number;
};

function applyPitchBendToNote(noteData: ActiveNoteData, expression: PitchBendNoteExpression, withheld: boolean): void {
    if (withheld) {
        return;
    }
    applyNoteExpression({
        trackId: noteData.instrumentTrackId,
        note: noteData.note,
        channel: noteData.channel,
        expression: {
            pitchBend: expression.pitchBend,
            pressure: noteData.pressure,
            slide: noteData.slide,
        },
        bendRangeSemitones: expression.bendRangeSemitones,
        sampleFrame: expression.sampleFrame,
    });
    if (noteData.osc) {
        noteData.osc.detune.setTargetAtTime(
            expression.baseDetune + expression.bendCents,
            expression.dispatchTime,
            0.003
        );
    }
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
            // The range used to be two hard-coded constants here (±2 and ±48),
            // restated a third time in cents for the fallback oscillator. It is
            // now resolved once from whatever the controller declared through
            // RPN 0 (audit MD-8), and that one number feeds both the engine
            // expression surface and the oscillator detune.
            const bendRangeSemitones = resolveBendRangeSemitones({ channel, mpeEnabled });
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
                applyPitchBendToNote(
                    noteData,
                    {
                        pitchBend: bendValue,
                        bendRangeSemitones,
                        sampleFrame: dispatchFrame,
                        baseDetune,
                        bendCents,
                        dispatchTime,
                    },
                    routedInputWithheld
                );
                return;
            }

            // A bend on a non-member channel moves the whole channel, so it is a
            // channel event of the take. Member-channel bend is per-note data,
            // recorded on the note it bends. Outside MPE the row is scoped to its
            // channel, as the loop below voices it; the zone master's is not.
            recordChannelEvent(deps, {
                trackId: targetTrackId,
                channel,
                event: { kind: 'pitchBend', value: bendValue, channelScoped: !mpeEnabled },
                timeStamp,
            });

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
                // It is deliberately *not* written back onto the note record:
                // only MPE member-channel bend is per-note data worth recording.
                applyPitchBendToNote(
                    noteData,
                    {
                        pitchBend: bendValue,
                        bendRangeSemitones,
                        sampleFrame: dispatchFrame,
                        baseDetune,
                        bendCents,
                        dispatchTime,
                    },
                    routedInputWithheld
                );
            }
        }
);
