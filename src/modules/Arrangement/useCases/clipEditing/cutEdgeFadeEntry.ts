import { type Clip } from '../../models/Track';

type CutEdgeFades = Partial<Pick<Clip, 'fadeInBeats' | 'fadeOutBeats'>>;

/** The fade fields a piece of a cut clip overrides: a cut edge has no fade. An edge the cut left alone keeps the clip's fade through the spread. */
export function cutEdgeFadeEntry(cut: { start: boolean; end: boolean }): CutEdgeFades {
    const entry: CutEdgeFades = {};
    if (cut.start) {
        entry.fadeInBeats = 0;
    }
    if (cut.end) {
        entry.fadeOutBeats = 0;
    }
    return entry;
}
