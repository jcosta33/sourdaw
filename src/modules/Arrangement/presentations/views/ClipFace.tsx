import { type CSSProperties, type ReactElement, type ReactNode, useSyncExternalStore } from 'react';

import { useStore } from '#/infra/store/useStore';
import { getCachedAudioBuffer, subscribeToAudioBufferCache } from '#/modules/AudioEngine/useCases';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { cn } from '#/utils/Styles/cn';

import { defaultTrackState, trackStore } from '../../stores/trackStore';
import { defaultWarpStateStoreState, warpStateStore } from '../../stores/warpStates';
import { playsDrumNotes } from '../../useCases/playsDrumNotes';
import { readSilentTrackIds } from '../../useCases/readSilentTrackIds';
import { useTimelinePalette } from '../hooks/useTimelinePalette';
import { clipColor, clipFade } from '../renderers/clipAppearance';
import {
    CLIP_PREVIEW_HEIGHT,
    CLIP_PREVIEW_WIDTH,
    type ClipPreviewSource,
    readClipPreviewPath,
} from '../renderers/clipPreviewPath';
import { type ClipInk } from '../renderers/timelinePalette';

const NO_NOTES: ClipPreviewSource['notes'] = [];
const EMPTY_TEMPO_MAP = { changes: [] };

type BodyColours = CSSProperties & Record<'--clip-top' | '--clip-bottom' | '--clip-edge', string>;

/** A muted clip's body is see-through over the lane it lies in on the arrangement. */
function bodyColours({ bodyTop, bodyBottom, edge }: ClipInk, muted: boolean): BodyColours {
    const share = clipFade({ muted, ghost: false }).body;
    const wash = (css: string): string => {
        if (!muted) {
            return css;
        }
        return `color-mix(in srgb, ${css} ${share * 100}%, var(--color-timeline-lane))`;
    };
    return { '--clip-top': wash(bodyTop.css), '--clip-bottom': wash(bodyBottom.css), '--clip-edge': wash(edge.css) };
}

function readAudioBuffer(bufferId: string | undefined): AudioBuffer | null {
    if (!bufferId) {
        return null;
    }
    return getCachedAudioBuffer({ bufferId });
}

type ClipFaceProps = {
    trackId: string;
    clipId: string;
    /** Drawn at the start of the preview row, which the preview gives way to. */
    marker?: ReactNode;
};

/**
 * A clip as the arrangement colours it: its name over a small picture of its notes or waveform. It
 * fills the nearest positioned box.
 */
export const ClipFace = ({ trackId, clipId, marker }: ClipFaceProps): ReactElement | null => {
    const palette = useTimelinePalette();
    const trackState = useStore(trackStore, defaultTrackState);
    const { notesByClipId } = useStore(midiStore, defaultMidiStoreState);
    const { tempo } = useStore(transportStore, defaultTransportState);
    const { changes } = useStore(tempoMapStore, EMPTY_TEMPO_MAP);
    const { states } = useStore(warpStateStore, defaultWarpStateStoreState);

    const track = trackState.tracks.find((candidate) => candidate.id === trackId);
    const clip = track?.clips.find((candidate) => candidate.id === clipId);
    const buffer = useSyncExternalStore(subscribeToAudioBufferCache, () => readAudioBuffer(clip?.audioBufferId));
    if (!track || !clip) {
        return null;
    }

    const muted = clip.muted || readSilentTrackIds(trackState).has(track.id);
    const ink = palette.clipInk(clipColor(clip, track.color), muted ? 'muted' : 'rest');
    const path = readClipPreviewPath({
        clip,
        notes: notesByClipId[clip.id] ?? NO_NOTES,
        drumNotes: playsDrumNotes(trackState.tracks, track),
        tempo,
        tempoChanges: changes,
        warp: clip.type === 'audio' ? states[clip.id] : undefined,
        buffer,
    });

    return (
        <>
            <span
                aria-hidden="true"
                data-slot="clip-body"
                className="block size-full rounded-[3px] bg-linear-to-b from-(--clip-top) to-(--clip-bottom) shadow-[inset_0_1px_0_var(--clip-edge)] forced-colors:border forced-colors:border-[ButtonText] forced-colors:bg-none"
                style={bodyColours(ink, muted)}
            />
            <span
                className="absolute top-1 right-[7.5px] left-1 truncate text-left text-dense leading-[15px]"
                style={{ color: palette.clipNameInk(muted).css }}
                title={clip.name}
            >
                {clip.name}
            </span>
            {marker ? (
                <span className="absolute bottom-1.5 left-1 flex size-2.5 items-center justify-center">{marker}</span>
            ) : null}
            {path ? (
                <svg
                    aria-hidden="true"
                    viewBox={`0 0 ${CLIP_PREVIEW_WIDTH} ${CLIP_PREVIEW_HEIGHT}`}
                    preserveAspectRatio="none"
                    className={cn(
                        'absolute right-2 bottom-[5px] h-3 forced-colors:fill-[CanvasText]',
                        marker ? 'w-[73px]' : 'w-[90px]'
                    )}
                    fill={ink.content.css}
                >
                    <path d={path} />
                </svg>
            ) : null}
        </>
    );
};
