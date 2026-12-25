/** A theme for renderer specs in which every token the timeline reads has its own colour. */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

export const TIMELINE_TEST_TOKENS = {
    '--color-bg-well': '#101112',
    '--color-bg-tray': '#202122',
    '--color-timeline-grid-bar': '#303132',
    '--color-timeline-grid-beat': '#404142',
    '--color-timeline-row-line': '#505152',
    '--color-timeline-folder-lane': '#606162',
    '--color-clip-ring': '#f0c080',
    '--color-clip-mark': '#d0c0b0',
    '--timeline-clip-edge-weight': '70%',
    '--timeline-clip-body-top-weight': '40%',
    '--timeline-clip-body-bottom-weight': '27%',
    '--timeline-clip-handle-alpha': '80%',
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

const applied = new Set<string>();

function declarationsOf(source: string, selector: string): [string, string][] {
    const start = source.indexOf(`${selector} {`);
    const block = source.slice(start, source.indexOf('\n}', start));
    return Array.from(block.matchAll(/(--[\w-]+):\s*([^;]+);/g)).map((match) => [match[1]!, match[2]!.trim()]);
}

/** The app's own tokens of one theme, read from the stylesheet. */
export function applyShippedTheme(theme: 'dark' | 'light'): void {
    const source = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8').replaceAll(
        /\/\*[\s\S]*?\*\//g,
        ''
    );
    const light = theme === 'light' ? declarationsOf(source, ':root.light') : [];
    for (const [property, value] of [...declarationsOf(source, '@theme'), ...light]) {
        document.documentElement.style.setProperty(property, value);
        applied.add(property);
    }
    resetResolvedTokenCache();
}

export function removeShippedTheme(): void {
    for (const property of applied) {
        document.documentElement.style.removeProperty(property);
    }
    applied.clear();
    resetResolvedTokenCache();
}
