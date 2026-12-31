import { type ReactElement, type Ref, use } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import { formatMusicalPosition } from '#/modules/Transport/useCases';

import { useMeterInput } from '../../hooks/useMeterInput';
import { type useTracks } from '../../hooks/useTracks';

import { ClipReceivingContext } from './ClipReceivingContext';
import { ClipSlot } from './ClipSlot';

type TrackClipSlotProps = {
    track: ReturnType<typeof useTracks>['tracks'][number];
    selectedClipId: string | null;
    onSelectClip: (clipId: string, byKeyboard: boolean) => void;
    triggerRef?: Ref<HTMLButtonElement>;
};

function sameCounts(previous: (number | null)[], next: (number | null)[]): boolean {
    return previous.length === next.length && previous.every((count, index) => count === next[index]);
}

/**
 * The slot for a track's clips. It subscribes to the note counts itself, so that a note written or recorded
 * renders the slot and not the editor under it.
 */
export const TrackClipSlot = ({
    track,
    selectedClipId,
    onSelectClip,
    triggerRef,
}: TrackClipSlotProps): ReactElement => {
    const receiving = use(ClipReceivingContext);
    const meter = useMeterInput();
    const noteCounts = useStoreSelector(
        midiStore,
        (state: MidiStoreState | null) =>
            track.clips.map((clip) => (clip.type === 'midi' ? (state?.notesByClipId[clip.id]?.length ?? 0) : null)),
        sameCounts
    );

    const clips = track.clips.map((clip, index) => ({
        id: clip.id,
        name: clip.name,
        startPosition: formatMusicalPosition({ ...meter, beat: clip.startBeat }),
        noteCount: noteCounts[index] ?? null,
    }));

    return (
        <ClipSlot
            trackName={track.name}
            clips={clips}
            selectedClipId={selectedClipId}
            onSelectClip={onSelectClip}
            receiving={receiving}
            triggerRef={triggerRef}
        />
    );
};
