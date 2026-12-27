/**
 * Whether the band's options key is shown, and whether the title it lies over in a narrow column gives way.
 * Both are read from here, so that neither shows without the other.
 */

import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { countHiddenRowTracks } from '../../models/HiddenRowTracks';
import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { useTracks } from '../hooks/useTracks';

type TrackOptionsReveal = { keyClassName: string; titleClassName: string };

/** At rest the key shows on hover or focus in the band, and always where there is no hover. */
const ON_DEMAND: TrackOptionsReveal = {
    keyClassName:
        'opacity-0 group-hover/band:opacity-100 group-focus-within/band:opacity-100 [@media(hover:none)]:opacity-100',
    titleClassName:
        '@max-[188px]/track-band:group-hover/band:opacity-0 @max-[188px]/track-band:group-focus-within/band:opacity-0 @max-[188px]/track-band:[@media(hover:none)]:opacity-0',
};

const IN_SIGHT: TrackOptionsReveal = {
    keyClassName: 'opacity-100',
    titleClassName: '@max-[188px]/track-band:opacity-0',
};

export const useTrackOptionsReveal = (isMenuOpen: boolean): TrackOptionsReveal => {
    const { tracks } = useTracks();
    const showHiddenTracks = useStoreSelector(timelineEditingStore, (state) => state?.showHiddenTracks ?? false);
    const hasHiddenTracks = countHiddenRowTracks(tracks) > 0;

    return isMenuOpen || showHiddenTracks || hasHiddenTracks ? IN_SIGHT : ON_DEMAND;
};
