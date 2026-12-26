/**
 * Whether the band's options key is in sight. The key, the title it lies over in a narrow column and the
 * master's bars all read it from here, so that none of them goes its own way.
 */

import { type RefObject, useEffect, useState, useSyncExternalStore } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { countHiddenRowTracks } from '../../models/HiddenRowTracks';
import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { useTracks } from '../hooks/useTracks';

type TrackOptionsReveal = { isInSight: boolean; keyClassName: string; titleClassName: string };

const OUT_OF_SIGHT: TrackOptionsReveal = { isInSight: false, keyClassName: 'opacity-0', titleClassName: '' };

const IN_SIGHT: TrackOptionsReveal = {
    isInSight: true,
    keyClassName: 'opacity-100',
    titleClassName: '@max-[188px]/track-band:opacity-0',
};

const NO_HOVER = '(hover: none)';

function subscribeToHover(onChange: () => void): () => void {
    const media = window.matchMedia(NO_HOVER);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
}

function readHasNoHover(): boolean {
    return window.matchMedia(NO_HOVER).matches;
}

/**
 * Whether the pointer is over the band, the options key has the focus or the keyboard's focus is in the
 * band. The listeners are the DOM's own: React's events would also bubble here from the band's portalled
 * menus and tooltips.
 */
function useIsBandVisited(
    bandRef: RefObject<HTMLElement | null>,
    optionsKeyRef: RefObject<HTMLElement | null>
): boolean {
    const [isPointerOver, setIsPointerOver] = useState(false);
    const [isFocusHeld, setIsFocusHeld] = useState(false);

    useEffect(() => {
        const band = bandRef.current;
        if (!band) {
            return undefined;
        }

        const handlePointerEnter = (): void => setIsPointerOver(true);
        const handlePointerLeave = (): void => setIsPointerOver(false);
        // The options key is never out of sight under the focus. Elsewhere in the band a press leaves the
        // focus too, which is not `:focus-visible` and brings nothing into sight.
        const handleFocusIn = ({ target }: FocusEvent): void => {
            const isOnOptionsKey = target === optionsKeyRef.current;
            setIsFocusHeld(isOnOptionsKey || (target instanceof Element && target.matches(':focus-visible')));
        };
        const handleFocusOut = (event: FocusEvent): void => {
            if (event.relatedTarget instanceof Node && band.contains(event.relatedTarget)) {
                return;
            }
            setIsFocusHeld(false);
        };

        band.addEventListener('pointerenter', handlePointerEnter);
        band.addEventListener('pointerleave', handlePointerLeave);
        band.addEventListener('focusin', handleFocusIn);
        band.addEventListener('focusout', handleFocusOut);

        return () => {
            band.removeEventListener('pointerenter', handlePointerEnter);
            band.removeEventListener('pointerleave', handlePointerLeave);
            band.removeEventListener('focusin', handleFocusIn);
            band.removeEventListener('focusout', handleFocusOut);
        };
    }, [bandRef, optionsKeyRef]);

    return isPointerOver || isFocusHeld;
}

export const useTrackOptionsReveal = (
    isMenuOpen: boolean,
    bandRef: RefObject<HTMLElement | null>,
    optionsKeyRef: RefObject<HTMLElement | null>
): TrackOptionsReveal => {
    const { tracks } = useTracks();
    const showHiddenTracks = useStoreSelector(timelineEditingStore, (state) => state?.showHiddenTracks ?? false);
    const hasHiddenTracks = countHiddenRowTracks(tracks) > 0;
    const isBandVisited = useIsBandVisited(bandRef, optionsKeyRef);
    const hasNoHover = useSyncExternalStore(subscribeToHover, readHasNoHover);

    const isHeld = isMenuOpen || showHiddenTracks || hasHiddenTracks;
    return isHeld || isBandVisited || hasNoHover ? IN_SIGHT : OUT_OF_SIGHT;
};
