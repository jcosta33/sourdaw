import { type ClipStretchStateSnapshot } from '../../events/arrangementClipAppActions';
import { type Clip } from '../../models/Track';

/** The loop fields a stretch rewrites. A field it leaves alone is absent. */
export type StretchLoopFields = Pick<
    ClipStretchStateSnapshot,
    'loopLength' | 'loopOriginBeat' | 'audioLoopPassOriginBeat'
>;

type StretchResult = Readonly<{
    endBeat: number;
    stretchMode: Clip['stretchMode'];
}>;

export const STRETCH_LOOP_KEYS = ['loopLength', 'loopOriginBeat', 'audioLoopPassOriginBeat'] as const;

/**
 * The loop fields of a clip stretched from its start to `endBeat`, so the whole
 * loop stretches with it (#8996). A stored loop length scales with the clip.
 *
 * The two loop anchors are timeline beats on the repeat grid. They scale about
 * the clip start only where the source itself stretches: an unstretched source,
 * like MIDI notes, is read in its own beats, which the stretch does not move.
 * An audio clip with only a beat offset keeps them too, as that offset does not
 * scale either.
 */
export function planStretchLoopFields(clip: Clip, { endBeat, stretchMode }: StretchResult): StretchLoopFields {
    const factor = (endBeat - clip.startBeat) / (clip.endBeat - clip.startBeat);
    if (!Number.isFinite(factor) || factor <= 0) {
        return {};
    }
    const fields = scaledLoopLength(clip, factor);
    if (clip.loopEnabled && stretchesSource(clip, stretchMode)) {
        Object.assign(fields, scaledLoopAnchors(clip, factor));
    }
    return fields;
}

function scaledLoopLength(clip: Clip, factor: number): StretchLoopFields {
    const scaled = (clip.loopLength ?? Number.NaN) * factor;
    if (!Number.isFinite(scaled) || scaled <= 0 || Object.is(scaled, clip.loopLength)) {
        return {};
    }
    return { loopLength: scaled };
}

function stretchesSource(clip: Clip, stretchMode: Clip['stretchMode']): boolean {
    if (clip.type !== 'audio' || clip.audioOffsetSeconds === undefined) {
        return false;
    }
    return stretchMode !== undefined && stretchMode !== 'off';
}

function scaledLoopAnchors(clip: Clip, factor: number): StretchLoopFields {
    const fields: StretchLoopFields = {};
    for (const key of ['loopOriginBeat', 'audioLoopPassOriginBeat'] as const) {
        const anchorBeat = clip[key];
        if (anchorBeat === undefined) {
            continue;
        }
        const scaledAnchorBeat = clip.startBeat + (anchorBeat - clip.startBeat) * factor;
        if (Number.isFinite(scaledAnchorBeat) && !Object.is(scaledAnchorBeat, anchorBeat)) {
            fields[key] = scaledAnchorBeat;
        }
    }
    return fields;
}
