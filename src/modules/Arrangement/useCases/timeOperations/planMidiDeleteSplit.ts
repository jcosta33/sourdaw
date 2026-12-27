import { continuesLoopingMidiPhase } from '#/utils/clipLoopOrigin';

import { type Clip } from '../../models/Track';
import { collectCompPlayedMediaWindows } from '../comping/collectCompPlayedMediaWindows';

import { type MidiSplitOperation } from './timeOperationDependencies';

type PlanMidiDeleteSplitInput = {
    trackId: string;
    clip: Clip;
    newClipId: string;
    splitTimelineBeat: number;
    discardBeforeTimelineBeat: number;
    /** Right edge of the surviving left piece when retaining comp-played media windows. */
    retainLeftPieceEndBeat?: number;
};

/**
 * Plan the MIDI split operation for a delete cut (global Delete Time or
 * selected-time-range deletion). A looping MIDI clip copies its whole loop
 * material; any other MIDI clip partitions around the cut and, when a left
 * piece survives, retains the media windows its comp layout plays (#5112,
 * #5212).
 */
export function planMidiDeleteSplit({
    trackId,
    clip,
    newClipId,
    splitTimelineBeat,
    discardBeforeTimelineBeat,
    retainLeftPieceEndBeat,
}: PlanMidiDeleteSplitInput): MidiSplitOperation | null {
    const midiOffset = clip.midiOffsetBeats ?? 0;
    if (continuesLoopingMidiPhase(clip)) {
        return {
            sourceClipId: clip.id,
            newClipId,
            splitBeat: splitTimelineBeat - clip.startBeat + midiOffset,
            copiesLoopMaterial: true,
        };
    }
    if (clip.type !== 'midi') {
        return null;
    }

    const split: MidiSplitOperation = {
        sourceClipId: clip.id,
        newClipId,
        splitBeat: splitTimelineBeat - clip.startBeat + midiOffset,
        discardBeforeBeat: discardBeforeTimelineBeat - clip.startBeat + midiOffset,
    };
    if (retainLeftPieceEndBeat !== undefined) {
        const retainWindows = collectCompPlayedMediaWindows({
            trackId,
            clip,
            pieceEndBeat: retainLeftPieceEndBeat,
        });
        if (retainWindows.length > 0) {
            split.retainOnSourceWindows = retainWindows;
        }
    }
    return split;
}
