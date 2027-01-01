/** A theme for renderer specs in which every token the timeline reads has its own colour. */

import { readStylesheet } from '#/styles/testing/readStylesheet';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

export const TIMELINE_TEST_TOKENS = {
    '--color-timeline-lane': '#101112',
    '--color-timeline-folder-row': '#202122',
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
    '--color-timeline-comp': '#50b878',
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
const declarationsByTheme = new Map<'dark' | 'light', readonly [string, string][]>();

function declarationsOf(source: string, selector: string): [string, string][] {
    const declarations: [string, string][] = [];
    let start = source.indexOf(`${selector} {`);
    while (start !== -1) {
        const block = source.slice(start, source.indexOf('\n}', start));
        declarations.push(
            ...Array.from(block.matchAll(/(--[\w-]+):\s*([^;]+);/g)).map((match): [string, string] => [
                match[1]!,
                match[2]!.trim(),
            ])
        );
        start = source.indexOf(`${selector} {`, start + 1);
    }
    return declarations;
}

function themeDeclarations(theme: 'dark' | 'light'): readonly [string, string][] {
    const cached = declarationsByTheme.get(theme);
    if (cached) {
        return cached;
    }

    const source = readStylesheet('src/styles/tokens.css').replaceAll(/\/\*[\s\S]*?\*\//g, '');
    const light = theme === 'light' ? declarationsOf(source, ':root.light') : [];
    const byProperty = new Map<string, string>();
    for (const [property, value] of [...declarationsOf(source, '@theme'), ...light]) {
        byProperty.set(property, value);
    }

    const declarations = Array.from(byProperty.entries());
    declarationsByTheme.set(theme, declarations);
    return declarations;
}

/** The app's own tokens of one theme, read from the stylesheet. */
export function applyShippedTheme(theme: 'dark' | 'light'): void {
    resetResolvedTokenCache();
    const { style } = document.documentElement;
    for (const [property, value] of themeDeclarations(theme)) {
        style.setProperty(property, value);
        applied.add(property);
    }
}

export function removeShippedTheme(): void {
    resetResolvedTokenCache();
    const { style } = document.documentElement;
    if (style.length > 0) {
        let onlyApplied = true;
        for (let index = 0; index < style.length; index++) {
            if (!applied.has(style.item(index))) {
                onlyApplied = false;
                break;
            }
        }
        if (onlyApplied) {
            document.documentElement.removeAttribute('style');
        } else {
            for (const property of applied) {
                style.removeProperty(property);
            }
        }
    }
    applied.clear();
}
