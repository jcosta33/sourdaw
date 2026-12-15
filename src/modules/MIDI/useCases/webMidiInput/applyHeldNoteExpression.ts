import { applyNoteExpression } from '#/modules/AudioEngine/useCases';

import { type ActiveNoteData } from '../../models/WebMidiTypes';

type ApplyNoteExpressionRequest = Parameters<typeof applyNoteExpression>[0];

/**
 * Forward the full expression currently sounding on a held live note to its
 * instrument voice.
 *
 * The instrument engines reset unspecified dimensions to neutral, so a
 * pressure or slide update must repeat whichever bend the voice is currently
 * sounding under — a channel or master wheel when one holds it, otherwise
 * the note's own MPE bend and declared range.
 */
export function applyHeldNoteExpression(noteData: ActiveNoteData, sampleFrame: number): void {
    const channelBend = noteData.channelPitchBend;
    const pitchBend = channelBend !== undefined ? channelBend.pitchBend : noteData.pitchBend;
    const bendRangeSemitones =
        channelBend !== undefined ? channelBend.bendRangeSemitones : noteData.pitchBendRangeSemitones;

    if (pitchBend === undefined && noteData.pressure === undefined && noteData.slide === undefined) {
        return;
    }

    const request: ApplyNoteExpressionRequest = {
        trackId: noteData.instrumentTrackId,
        note: noteData.note,
        channel: noteData.channel,
        expression: {
            pitchBend,
            pressure: noteData.pressure,
            slide: noteData.slide,
        },
        sampleFrame,
    };
    if (bendRangeSemitones !== undefined) {
        request.bendRangeSemitones = bendRangeSemitones;
    }

    applyNoteExpression(request);
}
