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

const STRETCH_LOOP_KEYS = ['loopLength', 'loopOriginBeat', 'audioLoopPassOriginBeat'] as const;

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
    const fields: StretchLoopFields = {};
    if (!Number.isFinite(factor) || factor <= 0) {
        return fields;
    }
    const scaledLength = (clip.loopLength ?? Number.NaN) * factor;
    if (Number.isFinite(scaledLength) && scaledLength > 0 && !Object.is(scaledLength, clip.loopLength)) {
        fields.loopLength = scaledLength;
    }
    const stretchesSource =
        clip.type === 'audio' &&
        clip.audioOffsetSeconds !== undefined &&
        stretchMode !== undefined &&
        stretchMode !== 'off';
    if (!clip.loopEnabled || !stretchesSource) {
        return fields;
    }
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

/** The clip's own values of the fields `changed` names, for the snapshot that puts them back. */
export function readStretchLoopFields(clip: StretchLoopFields, changed: StretchLoopFields): StretchLoopFields {
    const fields: StretchLoopFields = {};
    for (const key of STRETCH_LOOP_KEYS) {
        const value = clip[key];
        if (changed[key] !== undefined && value !== undefined) {
            fields[key] = value;
        }
    }
    return fields;
}

/** Whether the clip holds every loop field the snapshot carries. */
export function stretchLoopFieldsMatch(clip: StretchLoopFields, expected: StretchLoopFields): boolean {
    return STRETCH_LOOP_KEYS.every((key) => expected[key] === undefined || Object.is(clip[key], expected[key]));
}
