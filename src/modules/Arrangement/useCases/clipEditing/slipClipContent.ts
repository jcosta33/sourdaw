import { prepareClipMidiRowCoordinateShift } from '#/modules/MIDI/useCases';

import { takeLaneStore } from '../../stores/takeLaneStore';
import { getTrackStoreState } from '../getTrackStoreState';
import { updateClip } from '../updateClip';

import { audioClipSlipOwner } from './audioClipSlipOwner';
import { audioClipStartTrimState } from './audioClipStartTrimState';
import { planMidiSlip } from './planMidiSlip';
import { prepareAudioClipSlip } from './prepareAudioClipSlip';

/**
 * Slip clip content — slides internal content (audio or MIDI) within fixed boundaries.
 * Non-destructive: translates canonical audio source coordinates, or on MIDI clips
 * updates `midiOffsetBeats` and (for anchored looped clips) counter-shifts
 * `loopOriginBeat` so the loop window stays fixed and notes rotate seamlessly through
 * the loop without moving stored rows.
 *
 * A recorded inverse (`inverseRowShiftBeats !== undefined`) restores its captured
 * offset, row shift, and optional `restoreLoopOriginBeat` verbatim so legacy saved
 * history replays identically.
 */
export function slipClipContent(
    clipId: string,
    type: 'audio' | 'midi',
    newOffset: number,
    inverseRowShiftBeats?: number,
    rowCoordinates?: {
        restore?: unknown;
        refused?: boolean;
        capture?: Extract<ReturnType<typeof prepareClipMidiRowCoordinateShift>, { status: 'prepared' }>['capture'];
    },
    restoreLoopOriginBeat?: number | null
): boolean {
    if (type === 'audio') {
        const clip = getTrackStoreState()
            ?.tracks.flatMap((track) => track.clips)
            .find((row) => row.id === clipId);
        if (!clip) {
            return false;
        }
        const before = {
            clip,
            lanes: takeLaneStore.value?.lanes.filter((lane) => lane.trackId === clip.trackId) ?? [],
        };
        const after = prepareAudioClipSlip(
            before,
            newOffset,
            audioClipStartTrimState.timeline(audioClipStartTrimState.captureClock())
        );
        return after !== null && audioClipSlipOwner.write(before, after);
    }
    const refused = new Error('The complete MIDI coordinate shift could not be applied');
    let capture:
        Extract<ReturnType<typeof prepareClipMidiRowCoordinateShift>, { status: 'prepared' }>['capture'] | undefined;
    try {
        const didWrite = updateClip(clipId, (context) => {
            const plan = planMidiSlip(context, newOffset, {
                rowLiftBeats: inverseRowShiftBeats,
                loopOriginBeat: restoreLoopOriginBeat,
            });
            if (plan === 'refused') {
                throw refused;
            }
            const rowPlan = prepareClipMidiRowCoordinateShift({
                clipId,
                beatDelta: plan.rowShiftBeats,
                restore: rowCoordinates?.restore,
            });
            if (rowPlan.status === 'refused' || !rowPlan.apply()) {
                throw refused;
            }
            capture = rowPlan.capture;
            return plan.clip;
        });
        if (didWrite && rowCoordinates && capture) {
            rowCoordinates.capture = capture;
        }
        return didWrite;
    } catch (error) {
        if (error === refused) {
            if (rowCoordinates) {
                rowCoordinates.refused = true;
            }
            return false;
        }
        throw error;
    }
}
