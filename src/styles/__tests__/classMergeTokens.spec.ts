import { describe, expect, it } from 'vitest';

import { cn } from '../../utils/Styles/cn';
import { darkDeclarations } from '../testing/themeTokens';

// One row per token namespace: the utility prefix, a stock class that competes with every token in
// it, and a class of another kind that must survive beside it.
const namespaces = [
    { namespace: 'text', utility: 'text', stockPeer: 'text-[11px]', beside: 'text-lit' },
    { namespace: 'shadow', utility: 'shadow', stockPeer: 'shadow-none', beside: 'shadow-black/20' },
    { namespace: 'radius', utility: 'rounded', stockPeer: 'rounded-none', beside: 'border-lit' },
    { namespace: 'spacing', utility: 'h', stockPeer: 'h-4', beside: 'w-4' },
    { namespace: 'animate', utility: 'animate', stockPeer: 'animate-none', beside: 'text-lit' },
    { namespace: 'ease', utility: 'ease', stockPeer: 'ease-linear', beside: 'transition' },
];

// Prefixes the merge needs no list for: tailwind-merge takes any colour or font name, and Tailwind
// builds no utility from the others, so no two classes of theirs can compete.
const prefixesWithoutMerging = [
    'color',
    'font',
    'accent',
    'surface',
    'duration',
    'drag',
    'wheel',
    'knob',
    'slider',
    'double',
    'key',
    // Plain custom properties that no utility reads: the arrangement track row's light and shares,
    // and the mixer strip's light, edge and wash share.
    'track',
    'mixer',
    'lamp',
    // Tailwind reads `--default-*` as its fallback for a family, not as a utility.
    'default',
    // The size weights are read by the stylesheet's size rules; no utility is built from `--weight-*`.
    'weight',
];

// Exact custom-property names, not a prefix: each is read by name, as a var() or through resolveToken, and
// Tailwind builds no utility from it.
const tokensWithoutMerging = [
    '--screen-dim-alpha',
    '--loop-play-tint',
    '--loop-sound-stopped-weight',
    '--loop-sound-playing-min-lightness',
    '--loop-sound-playing-max-lightness',
    '--loop-sound-stopped-min-lightness',
    '--loop-sound-stopped-max-lightness',
    '--virtual-key-held-min-lightness',
    '--virtual-key-held-max-lightness',
    '--inset-tint-top',
    '--inset-tint-bottom',
    '--picture-tint',
    '--timeline-section-line-mix',
    '--signal-top-line-mix',
    '--timeline-flag-cloth-mix',
    '--timeline-flag-pole-share',
    '--timeline-overview-clip-alpha',
    '--timeline-overview-clip-ink-share',
    '--timeline-clip-source',
    '--timeline-clip-edge-weight',
    '--timeline-clip-body-top-weight',
    '--timeline-clip-body-bottom-weight',
    '--timeline-clip-handle-alpha',
    '--automation-fill-alpha',
    '--automation-line-min-lightness',
    '--automation-line-max-lightness',
    '--card-tint',
    '--card-tint-hover',
    '--card-kind-share',
    '--label-soft-share',
    '--automation-mode-text-share',
    '--label-tint-share',
    '--label-tint-hover-share',
    '--card-label-tint-share',
    '--waveform-rest-share',
    '--levain-rest-mix',
    '--knead-soft-share',
    '--knead-note-edge-share',
    '--master-bar-quiet-alpha',
    '--routing-selected-weight',
    '--routing-line-min-lightness',
    '--routing-line-max-lightness',
    '--pad-line-share',
    '--pad-line-ink',
    '--pad-edge-share',
    '--pad-text-share',
    '--pad-face-top',
    '--pad-face-bottom',
    '--pad-light-lightness',
    '--pad-light-chroma',
    '--pad-glow-share',
    '--pad-rest-line-share',
    '--pad-rest-glow-share',
    '--pad-shadow-chosen',
    '--pad-shadow-struck',
    '--pad-struck-ring',
    '--pad-step-shadow',
    '--pad-step-shadow-hit',
    '--pad-step-top-l',
    '--pad-step-top-l-rise',
    '--pad-step-bottom-l',
    '--pad-step-bottom-l-rise',
    '--pad-step-chroma',
    '--pad-step-chroma-rise',
    '--pad-step-ink-flip',
    '--pad-step-shadow-now',
    '--piano-roll-note-edge-share',
    '--piano-roll-ghost-share',
    '--piano-roll-silent-share',
];

const tokenClasses = namespaces.flatMap(({ namespace, utility, stockPeer, beside }) => {
    const prefix = `--${namespace}-`;
    return Array.from(darkDeclarations.keys())
        .filter((name) => name.startsWith(prefix) && !name.slice(prefix.length).includes('--'))
        .map((name) => ({ tokenClass: `${utility}-${name.slice(prefix.length)}`, namespace, stockPeer, beside }));
});

describe('class merging of token names', () => {
    it('reads names from every namespace it checks', () => {
        const found = new Set(tokenClasses.map(({ namespace }) => namespace));

        expect([...found].sort()).toEqual(namespaces.map(({ namespace }) => namespace).sort());
    });

    it('has a decision for every token prefix in the theme', () => {
        const decided = new Set([...namespaces.map(({ namespace }) => namespace), ...prefixesWithoutMerging]);
        const undecided = Array.from(darkDeclarations.keys()).filter(
            (name) => !decided.has(name.split('-')[2] ?? '') && !tokensWithoutMerging.includes(name)
        );

        expect(undecided).toEqual([]);
    });

    it.each(tokenClasses)('keeps $tokenClass beside $beside', ({ tokenClass, beside }) => {
        expect(cn(tokenClass, beside)).toBe(`${tokenClass} ${beside}`);
        expect(cn(beside, tokenClass)).toBe(`${beside} ${tokenClass}`);
    });

    it.each(tokenClasses)('lets the later of $tokenClass and $stockPeer win', ({ tokenClass, stockPeer }) => {
        expect(cn(stockPeer, tokenClass)).toBe(tokenClass);
        expect(cn(tokenClass, stockPeer)).toBe(stockPeer);
    });
});
