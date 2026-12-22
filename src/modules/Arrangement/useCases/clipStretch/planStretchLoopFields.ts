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
 * loop stretches with its source (#8996). A source that does not stretch, MIDI
 * notes or audio with no stretch mode after the edit, is read in its own beats
 * and keeps every loop field: a stored length repeats it as moving the end
 * would, and a looped clip with none still loops its own new duration.
 *
 * Where the source stretches, a stored loop length scales with the clip, loop
 * on or off. The two loop anchors are timeline beats on the repeat grid and
 * scale about the clip start while the loop is on. An audio clip with only a
 * beat offset keeps them, as that offset does not scale either.
 */
export function planStretchLoopFields(clip: Clip, { endBeat, stretchMode }: StretchResult): StretchLoopFields {
    const factor = (endBeat - clip.startBeat) / (clip.endBeat - clip.startBeat);
    // Scaling an anchor by one can still move it a rounding step, so no stretch writes nothing.
    if (factor === 1 || !Number.isFinite(factor) || factor <= 0 || !stretchesSource(clip, stretchMode)) {
        return {};
    }
    const fields = scaledLoopLength(clip, factor);
    if (clip.loopEnabled && clip.audioOffsetSeconds !== undefined) {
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
    return clip.type === 'audio' && stretchMode !== undefined && stretchMode !== 'off';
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
