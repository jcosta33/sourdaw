/** A theme for renderer specs in which every token the timeline reads has its own colour. */

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

export const TIMELINE_TEST_TOKENS = {
    '--color-bg-well': '#101112',
    '--color-bg-tray': '#202122',
    '--color-timeline-grid-bar': '#303132',
    '--color-timeline-grid-beat': '#404142',
    '--color-timeline-row-line': '#505152',
    '--color-timeline-folder-lane': '#606162',
    '--color-lit': '#f0c080',
    '--color-clip-body-top-ground': '#181614',
    '--color-clip-body-bottom-ground': '#121110',
    '--color-clip-note-ground': '#f0ece2',
    '--color-clip-edge': '#d0c0b0',
    '--color-text-primary': '#f0ece0',
    '--color-text-secondary': '#c0bcb0',
    '--color-text-tertiary': '#a09c90',
    '--color-state-selection': '#6090c0',
    '--color-accent-lavender': '#a898c4',
    '--color-accent-cyan': '#80b8c4',
    '--color-state-play': '#50b878',
    '--color-playhead': '#f8e0b0',
    '--color-playhead-glow': 'rgba(224, 160, 88, 0.45)',
    '--color-clip-name': '#f4e8d8',
} as const;

export function applyTimelineTestTokens(): void {
    for (const [property, value] of Object.entries(TIMELINE_TEST_TOKENS)) {
        document.documentElement.style.setProperty(property, value);
    }
    resetResolvedTokenCache();
}

export function removeTimelineTestTokens(): void {
    for (const property of Object.keys(TIMELINE_TEST_TOKENS)) {
        document.documentElement.style.removeProperty(property);
    }
    resetResolvedTokenCache();
}
