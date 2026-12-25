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
    'lamp',
];

// Exact custom-property names that no utility reads, so no class of theirs can compete.
const tokensWithoutMerging = [
    '--inset-tint-top',
    '--inset-tint-bottom',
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
    '--pad-shadow-rest',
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
