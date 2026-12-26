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

/** Keys that on their own do nothing to a control. */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta']);

function subscribeToHover(onChange: () => void): () => void {
    const media = window.matchMedia(NO_HOVER);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
}

function readHasNoHover(): boolean {
    return window.matchMedia(NO_HOVER).matches;
}

/**
 * Whether the pointer is over the band or the keyboard's focus is in it. The listeners are the DOM's own:
 * React's events would also bubble here from the band's portalled menus and tooltips.
 */
function useIsBandVisited(bandRef: RefObject<HTMLElement | null>): boolean {
    const [isPointerOver, setIsPointerOver] = useState(false);
    const [hasKeyboardFocus, setHasKeyboardFocus] = useState(false);

    useEffect(() => {
        const band = bandRef.current;
        if (!band) {
            return undefined;
        }

        const handlePointerEnter = (): void => setIsPointerOver(true);
        const handlePointerLeave = (): void => setIsPointerOver(false);
        // A press also leaves the focus in the band, and that focus is not `:focus-visible`.
        const handleFocusIn = (event: FocusEvent): void => {
            setHasKeyboardFocus(event.target instanceof Element && event.target.matches(':focus-visible'));
        };
        const handleFocusOut = (event: FocusEvent): void => {
            if (event.relatedTarget instanceof Node && band.contains(event.relatedTarget)) {
                return;
            }
            setHasKeyboardFocus(false);
        };
        // A key press turns the focus a press left here into the keyboard's, with no new `focusin`.
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (!MODIFIER_KEYS.has(event.key)) {
                setHasKeyboardFocus(true);
            }
        };

        band.addEventListener('keydown', handleKeyDown);
        band.addEventListener('pointerenter', handlePointerEnter);
        band.addEventListener('pointerleave', handlePointerLeave);
        band.addEventListener('focusin', handleFocusIn);
        band.addEventListener('focusout', handleFocusOut);

        return () => {
            band.removeEventListener('keydown', handleKeyDown);
            band.removeEventListener('pointerenter', handlePointerEnter);
            band.removeEventListener('pointerleave', handlePointerLeave);
            band.removeEventListener('focusin', handleFocusIn);
            band.removeEventListener('focusout', handleFocusOut);
        };
    }, [bandRef]);

    return isPointerOver || hasKeyboardFocus;
}

export const useTrackOptionsReveal = (
    isMenuOpen: boolean,
    bandRef: RefObject<HTMLElement | null>
): TrackOptionsReveal => {
    const { tracks } = useTracks();
    const showHiddenTracks = useStoreSelector(timelineEditingStore, (state) => state?.showHiddenTracks ?? false);
    const hasHiddenTracks = countHiddenRowTracks(tracks) > 0;
    const isBandVisited = useIsBandVisited(bandRef);
    const hasNoHover = useSyncExternalStore(subscribeToHover, readHasNoHover);

    const isHeld = isMenuOpen || showHiddenTracks || hasHiddenTracks;
    return isHeld || isBandVisited || hasNoHover ? IN_SIGHT : OUT_OF_SIGHT;
};
