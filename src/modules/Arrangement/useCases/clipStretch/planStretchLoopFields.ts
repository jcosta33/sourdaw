import { captureAudioSourceState } from '#/utils/audioSourceTime';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { type ClipStretchStateSnapshot } from '../../events/arrangementClipAppActions';
import { type Clip } from '../../models/Track';
import { liveTempoTimeline } from '../liveTempoTimeline';

import { effectiveStretchRate } from './effectiveStretchRate';

/** The timeline loop and canonical source fields a stretch rewrites. A field it leaves alone is absent. */
export type StretchLoopFields = { [Key in StretchFieldKey]?: StretchFieldNumber<Key> };

/** The snapshot shape of those fields, where `null` restores an originally absent canonical field. */
export type StretchSnapshotFields = Pick<ClipStretchStateSnapshot, StretchFieldKey>;

type StretchResult = Readonly<{
    stretchMode: Clip['stretchMode'];
    stretchRatio?: number;
}>;

export const STRETCH_LOOP_KEYS = ['loopLength', 'loopOriginBeat', 'audioLoopPassOriginBeat'] as const;
export const STRETCH_SOURCE_KEYS = [
    'audioOffsetSeconds',
    'audioUnwrappedOffsetSeconds',
    'audioLoopStartSeconds',
    'audioLoopPassEntrySeconds',
] as const;
export const STRETCH_LOOP_STATE_KEYS = [...STRETCH_LOOP_KEYS, ...STRETCH_SOURCE_KEYS] as const;
export const STRETCH_CANONICAL_SOURCE_KEYS = ['audioLoopPassOriginBeat', ...STRETCH_SOURCE_KEYS] as const;

type StretchFieldKey = (typeof STRETCH_LOOP_STATE_KEYS)[number];
type StretchFieldNumber<Key extends StretchFieldKey> = Exclude<ClipStretchStateSnapshot[Key], null | undefined>;
type LoopAnchorKey = 'loopOriginBeat' | 'audioLoopPassOriginBeat';

/**
 * The loop fields of a clip whose source rate changes, so the whole loop keeps
 * its source spans (#8996). MIDI notes, and audio whose effective playback rate
 * does not change, keep every loop field: a stored length repeats them, and a
 * looped clip with none still loops its own new duration.
 *
 * Where the rate changes, the loop length scales by the before/after rate ratio,
 * loop on or off. The loop anchor is restamped at the head when the loop turns
 * on, so it scales while the loop is on, including on a beat-offset-only clip
 * whose playback still reads it. The audio pass origin is the repeat grid that
 * survives cuts and loop-off stretches, so it scales even while the loop is
 * off when the clip carries canonical source seconds. A beat-offset-only clip
 * with the loop off keeps that pass origin, as that offset does not scale
 * either. With the loop on it carries its played source state into canonical
 * source seconds, including the pass origin at its head.
 */
export function planStretchLoopFields(clip: Clip, { stretchMode, stretchRatio }: StretchResult): StretchLoopFields {
    if (clip.type !== 'audio') {
        return {};
    }
    const beforeRate = effectiveStretchRate(clip.stretchMode, clip.stretchRatio);
    const afterRate = effectiveStretchRate(stretchMode, stretchRatio ?? clip.stretchRatio);
    const factor = beforeRate / afterRate;
    // Scaling an anchor by one can still move it a rounding step, so no stretch writes nothing.
    if (factor === 1 || !Number.isFinite(factor) || factor <= 0) {
        return {};
    }
    const fields = scaledLoopLength(clip, factor);
    Object.assign(fields, beatOffsetLoopSourceFields(clip));
    if (clip.audioOffsetSeconds !== undefined) {
        Object.assign(fields, scaledLoopAnchors(clip, factor, ['audioLoopPassOriginBeat']));
    }
    if (clip.loopEnabled) {
        Object.assign(fields, scaledLoopAnchors(clip, factor, ['loopOriginBeat']));
    }
    return fields;
}

/**
 * A legacy beat-offset-only loop has no canonical source seconds. A rate
 * change moves its head and loop region unless the source state it actually
 * plays is carried into those fields; the timeline loop geometry still scales
 * around the same start.
 */
function beatOffsetLoopSourceFields(clip: Clip): StretchLoopFields {
    if (clip.loopEnabled !== true || clip.audioOffsetSeconds !== undefined) {
        return {};
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: true,
    });
    if (!(loopLengthBeats > 0)) {
        return {};
    }
    const source = captureAudioSourceState(clip, loopLengthBeats, liveTempoTimeline.tempoAtBeat(clip.startBeat));
    if (!source) {
        return {};
    }
    return {
        audioOffsetSeconds: source.audioOffsetSeconds,
        audioUnwrappedOffsetSeconds: source.audioUnwrappedOffsetSeconds,
        audioLoopStartSeconds: source.audioLoopStartSeconds ?? source.audioOffsetSeconds,
        audioLoopPassEntrySeconds: source.audioLoopPassEntrySeconds ?? source.audioOffsetSeconds,
        audioLoopPassOriginBeat: source.audioLoopPassOriginBeat ?? clip.startBeat,
    };
}

function scaledLoopLength(clip: Clip, factor: number): StretchLoopFields {
    const scaled = (clip.loopLength ?? Number.NaN) * factor;
    if (!Number.isFinite(scaled) || scaled <= 0 || Object.is(scaled, clip.loopLength)) {
        return {};
    }
    return { loopLength: scaled };
}

function scaledLoopAnchors(clip: Clip, factor: number, keys: readonly LoopAnchorKey[]): StretchLoopFields {
    const fields: StretchLoopFields = {};
    for (const key of keys) {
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
