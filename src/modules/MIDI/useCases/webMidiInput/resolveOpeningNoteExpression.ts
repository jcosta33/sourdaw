import { PITCH_BEND_CENTER } from '#/utils/midiData';

import { MPE_FIRST_MEMBER_CHANNEL } from '../../models/MidiControllerState';
import { type ActiveNoteData } from '../../models/WebMidiTypes';
import { type AdmittedChannelWheels } from '../../repositories/webMidi/captureAdmittedWheels';

import { resolveBendRangeSemitones } from './resolveBendRangeSemitones';
import { resolveChannelBendAtNoteStart } from './resolveChannelBendAtNoteStart';

const CENTS_PER_SEMITONE = 100;

type ResolveOpeningNoteExpressionInput = {
    noteData: ActiveNoteData;
    channel: number;
    mpeEnabled: boolean;
    admittedWheels: AdmittedChannelWheels | undefined;
};

/**
 * Finalize the opening pitch bend on `noteData` and return any detune in cents
 * for the built-in oscillator.
 *
 * A centered (`0`) onset member bend is cleared so the voice falls back to the
 * zone master wheel without persisting a spurious zero bend, whether the
 * centered value arrived with the note-on or through a later admitted change.
 */
export function resolveOpeningNoteExpression({
    noteData,
    channel,
    mpeEnabled,
    admittedWheels,
}: ResolveOpeningNoteExpressionInput): number | undefined {
    const isMember = mpeEnabled && channel >= MPE_FIRST_MEMBER_CHANNEL;
    if (isMember && noteData.pitchBend === 0) {
        noteData.pitchBend = undefined;
        noteData.pitchBendRangeSemitones = undefined;
    }

    if (isMember && noteData.pitchBend !== undefined) {
        const bendRangeSemitones =
            noteData.pitchBendRangeSemitones ?? resolveBendRangeSemitones({ channel, mpeEnabled });
        noteData.pitchBendRangeSemitones = bendRangeSemitones;
        if (noteData.pitchBend === 0) {
            return undefined;
        }
        return (noteData.pitchBend / PITCH_BEND_CENTER) * bendRangeSemitones * CENTS_PER_SEMITONE;
    }

    const startBend = resolveChannelBendAtNoteStart({
        channel,
        mpeEnabled,
        ownPitchBend: noteData.pitchBend,
        admittedWheels,
    });
    if (!startBend) {
        return undefined;
    }
    noteData.channelPitchBend = {
        pitchBend: startBend.pitchBend,
        bendRangeSemitones: startBend.bendRangeSemitones,
    };
    return startBend.detuneCents;
}
