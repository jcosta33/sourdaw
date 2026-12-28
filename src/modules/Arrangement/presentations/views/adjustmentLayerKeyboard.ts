import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

import { handleRovingRowKeyDown } from '#/utils/UI/rovingRowKeyboard';

import type { AdjustmentRegion } from '../../stores/adjustmentLayer';

// A focused layer row treats the playhead as its cursor: Enter adds a region
// there, the route Alt+click takes at the pointer. A focused region opens its
// inspector on Enter or Space, as a double-click does, and moves by arrow nudges; its
// edge separators resize it by the same nudges.

/** The shortest region a resize may leave, by pointer or keyboard. */
export const MIN_REGION_BEATS = 0.25;
/** Arrow keys nudge a region or its edge by a sixteenth; Shift nudges by a beat. */
const NUDGE_BEATS = 0.25;
const LARGE_NUDGE_BEATS = 1;

export type RegionEdge = 'start' | 'end';
export type RegionFade = 'fadeIn' | 'fadeOut';

/** The longest fade allowed without overlapping the opposite fade inside the region. */
export const getMaxFadeBeats = (region: { startBeat: number; endBeat: number }, otherFadeBeats: number): number => {
    const regionWidthBeats = Math.max(0.0001, region.endBeat - region.startBeat);
    return Math.max(0, regionWidthBeats - otherFadeBeats);
};

type MenuPosition = { x: number; y: number };

type LayerRowKeyActions = {
    openMenu: (position: MenuPosition) => void;
    addRegionAtPlayhead: () => void;
};

type RegionKeyActions = {
    openMenu: (position: MenuPosition) => void;
    openInspector: () => void;
    remove: () => void;
    move: (startBeat: number, endBeat: number) => void;
};

const opensContextMenu = (event: ReactKeyboardEvent): boolean =>
    event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');

const isPlainKey = (event: ReactKeyboardEvent, key: string): boolean =>
    event.key === key && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;

const isDestructiveKey = (event: ReactKeyboardEvent): boolean => event.key === 'Delete' || event.key === 'Backspace';

/** The arrow nudge a key asks for, or null for any other key. */
const readNudgeBeats = (event: ReactKeyboardEvent): number | null => {
    if (event.altKey || event.ctrlKey || event.metaKey) {
        return null;
    }
    const step = event.shiftKey ? LARGE_NUDGE_BEATS : NUDGE_BEATS;
    if (event.key === 'ArrowLeft') {
        return -step;
    }
    return event.key === 'ArrowRight' ? step : null;
};

const claimKey = (event: ReactKeyboardEvent): void => {
    event.preventDefault();
    event.stopPropagation();
};

/** A region may start far left of the view, so the menu never stands left of its row. */
const menuPositionBelow = (element: HTMLElement): MenuPosition => {
    const rect = element.getBoundingClientRect();
    const row = element.closest('[role="row"]') ?? element;
    return { x: Math.max(rect.left, row.getBoundingClientRect().left), y: rect.bottom };
};

/** The row's own key, or one of its layer keys; the bands and edges answer for themselves. */
const isRowOrLayerKey = (event: ReactKeyboardEvent): boolean =>
    event.target === event.currentTarget ||
    (event.target instanceof Element && event.target.closest('[data-layer-controls]') !== null);

export const handleLayerRowKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, actions: LayerRowKeyActions) => {
    // Claimed on a layer key too: the browser's own context menu carries no pointer position to add at.
    if (opensContextMenu(event) && isRowOrLayerKey(event) && event.target instanceof HTMLElement) {
        claimKey(event);
        actions.openMenu(menuPositionBelow(event.target));
        return;
    }
    // Claimed on the row and its layer keys so Delete/Backspace never leak to window clip or time-range deletion.
    if (isDestructiveKey(event) && isRowOrLayerKey(event)) {
        claimKey(event);
        return;
    }
    if (event.target !== event.currentTarget) {
        return;
    }
    // Space stays the transport's; only Enter adds a region.
    if (event.key === ' ') {
        return;
    }
    handleRovingRowKeyDown(event, 'vertical', actions.addRegionAtPlayhead);
};

export const handleRegionKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    region: AdjustmentRegion,
    actions: RegionKeyActions
) => {
    if (opensContextMenu(event)) {
        claimKey(event);
        actions.openMenu(menuPositionBelow(event.currentTarget));
        return;
    }
    // The shortcuts leave Space to a focused button, so it does what Enter does.
    if (isPlainKey(event, 'Enter') || isPlainKey(event, ' ')) {
        claimKey(event);
        actions.openInspector();
        return;
    }
    if (isPlainKey(event, 'Delete') || isPlainKey(event, 'Backspace')) {
        claimKey(event);
        actions.remove();
        return;
    }
    if (isDestructiveKey(event)) {
        claimKey(event);
        return;
    }
    const nudge = readNudgeBeats(event);
    if (nudge === null) {
        return;
    }
    claimKey(event);
    const startBeat = Math.max(0, region.startBeat + nudge);
    if (startBeat !== region.startBeat) {
        actions.move(startBeat, startBeat + (region.endBeat - region.startBeat));
    }
};

export const handleRegionEdgeKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    region: AdjustmentRegion,
    edge: RegionEdge,
    move: (startBeat: number, endBeat: number) => void
) => {
    if (isDestructiveKey(event)) {
        claimKey(event);
        return;
    }
    const nudge = readNudgeBeats(event);
    if (nudge === null) {
        return;
    }
    claimKey(event);
    if (edge === 'start') {
        const startBeat = Math.max(0, Math.min(region.startBeat + nudge, region.endBeat - MIN_REGION_BEATS));
        if (startBeat !== region.startBeat) {
            move(startBeat, region.endBeat);
        }
        return;
    }
    const endBeat = Math.max(region.startBeat + MIN_REGION_BEATS, region.endBeat + nudge);
    if (endBeat !== region.endBeat) {
        move(region.startBeat, endBeat);
    }
};

type FadeKeyTarget = { claim: true; nextFade: number | null } | { claim: false };

const computeFadeKeyTarget = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    currentFade: number,
    maxFade: number
): FadeKeyTarget => {
    const step = event.shiftKey ? LARGE_NUDGE_BEATS : NUDGE_BEATS;
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
        return {
            claim: true,
            nextFade: currentFade >= maxFade ? null : Math.max(0, Math.min(maxFade, currentFade + step)),
        };
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
        return { claim: true, nextFade: Math.max(0, Math.min(maxFade, currentFade - step)) };
    }
    if (event.shiftKey) {
        return { claim: false };
    }
    if (event.key === 'Home') {
        return { claim: true, nextFade: 0 };
    }
    if (event.key === 'End') {
        return { claim: true, nextFade: currentFade >= maxFade ? null : maxFade };
    }
    return { claim: false };
};

export const handleRegionFadeKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    region: AdjustmentRegion,
    fade: RegionFade,
    setFades: (fadeInBeats: number, fadeOutBeats: number) => void
): void => {
    if (isDestructiveKey(event)) {
        claimKey(event);
        return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) {
        return;
    }

    const currentFade = fade === 'fadeIn' ? region.fadeInBeats : region.fadeOutBeats;
    const otherFade = fade === 'fadeIn' ? region.fadeOutBeats : region.fadeInBeats;
    const maxFade = getMaxFadeBeats(region, otherFade);
    const target = computeFadeKeyTarget(event, currentFade, maxFade);
    if (!target.claim) {
        return;
    }

    claimKey(event);
    if (target.nextFade === null || target.nextFade === currentFade) {
        return;
    }
    if (fade === 'fadeIn') {
        setFades(target.nextFade, otherFade);
        return;
    }
    setFades(otherFade, target.nextFade);
};
