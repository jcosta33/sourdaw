import { type Track } from '#/modules/Arrangement/stores';
import { applyTrackMidiFx } from '#/utils/trackMidiFx/applyTrackMidiFx';
import { type TrackMidiFxNote, type TrackMidiFxProbabilitySelector } from '#/utils/trackMidiFx/trackMidiFxDevice';

type ApplyPassMidiFxInput<TNote extends TrackMidiFxNote> = {
    track: Pick<Track, 'midiFx'>;
    notes: readonly TNote[];
    projectProbabilitySeed: number;
    selectProbability: TrackMidiFxProbabilitySelector;
    clipId: string;
    /** The take a frozen clip repeats; its notes roll under the source clip's id, as live rolls them. */
    frozenSource: { sourceClipId: string } | undefined;
    absoluteOccurrenceIndex: number;
};

/** The track's MIDI FX over one pass of a clip's notes in the offline render, the law live playback runs. */
export function applyPassMidiFx<TNote extends TrackMidiFxNote>({
    track,
    notes,
    projectProbabilitySeed,
    selectProbability,
    clipId,
    frozenSource,
    absoluteOccurrenceIndex,
}: ApplyPassMidiFxInput<TNote>): readonly TNote[] {
    return applyTrackMidiFx({
        midiFx: track.midiFx,
        notes,
        pass: { projectProbabilitySeed, clipId: frozenSource?.sourceClipId ?? clipId, absoluteOccurrenceIndex },
        selectProbability,
    });
}
