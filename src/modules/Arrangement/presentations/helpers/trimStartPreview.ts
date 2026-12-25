import { type Clip } from '../../models/Track';
import { type ClipPreviewPosition } from '../../stores/clipDragPreviewRef';
import { relocateAudioSourceTimeFields } from '../../useCases/clip/relocateAudioSourceTimeFields';
import { audioClipStartTrimState } from '../../useCases/clipEditing/audioClipStartTrimState';
import { clipHasNotesBeforeOffset } from '../../useCases/clipEditing/clipHasNotesBeforeOffset';
import { planStartTrim } from '../../useCases/clipEditing/planStartTrim';
import { prepareAudioClipStartTrim } from '../../useCases/clipEditing/prepareAudioClipStartTrim';

type PreviewAudioSource = ReturnType<typeof relocateAudioSourceTimeFields> &
    Pick<Clip, 'loopOriginBeat' | 'loopLength'>;

export function previewAudioSource(clip: Clip): PreviewAudioSource {
    const source: PreviewAudioSource = relocateAudioSourceTimeFields(clip, 0);
    if (clip.loopOriginBeat !== undefined) {
        source.loopOriginBeat = clip.loopOriginBeat;
    }
    if (clip.loopLength !== undefined) {
        source.loopLength = clip.loopLength;
    }
    return source;
}

export type TrimStartPreviewInput = {
    orig: ClipPreviewPosition;
    newStart: number;
    clipType: 'audio' | 'midi' | undefined;
    audioSource: Clip | undefined;
    midiSource: Clip | undefined;
    audioClock: ReturnType<typeof audioClipStartTrimState.captureClock> | undefined;
};

function trimAudioPreviewSource(
    audioSource: Clip | undefined,
    newStart: number,
    audioClock: TrimStartPreviewInput['audioClock']
): Clip | null {
    if (!audioSource || !audioClock) {
        return null;
    }
    return prepareAudioClipStartTrim(audioSource, newStart, audioClipStartTrimState.timeline(audioClock));
}

function nextMidiOffsetBeats(
    origOffset: number | undefined,
    clipType: 'audio' | 'midi' | undefined,
    delta: number
): number | undefined {
    if (clipType !== 'midi') {
        return origOffset;
    }
    return (origOffset ?? 0) + delta;
}

function applyMidiTrimLoopOrigin(
    nextPosition: ClipPreviewPosition,
    midiSource: Clip,
    newStart: number
): 'unchanged' | 'ok' | 'refused' {
    if (!(newStart < midiSource.endBeat) || newStart === midiSource.startBeat) {
        return 'unchanged';
    }
    const midiTrimPlan = planStartTrim(midiSource, newStart, {
        hasNotesBeforeOffset: clipHasNotesBeforeOffset(midiSource, Math.max(0, newStart)),
    });
    if (midiTrimPlan === 'refused') {
        return 'refused';
    }
    if (midiTrimPlan && midiTrimPlan.clip.loopOriginBeat !== undefined) {
        nextPosition.loopOriginBeat = midiTrimPlan.clip.loopOriginBeat;
    }
    return 'ok';
}

/**
 * Computes the ephemeral `trim-start` drag preview position so the drawn clip
 * matches the content offset and loop anchor `trimClipStart` commits on release.
 * `midiOffsetBeats` stays unwrapped during the drag because `midiNotes` stay
 * unshifted until mouseup.
 */
export function resolveTrimStartPreviewPosition({
    orig,
    newStart,
    clipType,
    audioSource,
    midiSource,
    audioClock,
}: TrimStartPreviewInput): ClipPreviewPosition | null {
    const trimmed = trimAudioPreviewSource(audioSource, newStart, audioClock);
    if (clipType === 'audio' && !trimmed) {
        return null;
    }

    const delta = newStart - orig.startBeat;
    const sourceFields = trimmed ? previewAudioSource(trimmed) : {};
    const nextPosition: ClipPreviewPosition = {
        ...orig,
        ...sourceFields,
        startBeat: newStart,
        audioOffsetBeats: (orig.audioOffsetBeats ?? 0) + delta,
        midiOffsetBeats: nextMidiOffsetBeats(orig.midiOffsetBeats, clipType, delta),
    };

    if (
        clipType === 'midi' &&
        midiSource &&
        applyMidiTrimLoopOrigin(nextPosition, midiSource, newStart) === 'refused'
    ) {
        return null;
    }

    return nextPosition;
}
