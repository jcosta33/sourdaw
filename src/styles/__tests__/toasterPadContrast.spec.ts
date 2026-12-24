import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import { contrastRatio, mix, mixInOklab, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

const stylesheet = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8');
const padTint = /@utility pad-tint \{([^}]*)\}/u.exec(stylesheet)?.[1] ?? '';

// The share of the glow's middle strength that reaches the top of the engine's name, at the pad's foot.
const GLOW_AT_ENGINE = 0.45;
const REST_STRENGTH = 0.08;

function share(theme: Theme, token: string): number {
    return Number(readThemeToken(theme, token).replace('%', '')) / 100;
}

function lineColour(theme: Theme, pad: string): string {
    return mixInOklab(pad, readThemeToken(theme, '--pad-line-ink'), share(theme, '--pad-line-share'));
}

/** `--pad-edge` and `--pad-text` as `pad-tint` declares them. */
function derived(theme: Theme, pad: string, name: '--pad-edge' | '--pad-text'): string {
    const declared = {
        '--pad-edge': ['--pad-edge-share', '--pad-face-bottom'],
        '--pad-text': ['--pad-text-share', '--pad-line-ink'],
    }[name];
    const [shareToken = '', groundToken = ''] = declared;
    const rule = `${name}: color-mix(in oklab, var(--pad-line) var(${shareToken}), var(${groundToken}));`;
    if (!padTint.includes(rule)) {
        throw new Error(`main.css has no readable ${name} mix`);
    }
    return mixInOklab(lineColour(theme, pad), readThemeToken(theme, groundToken), share(theme, shareToken));
}

function faces(theme: Theme): string[] {
    return [readThemeToken(theme, '--pad-face-top'), readThemeToken(theme, '--pad-face-bottom')];
}

/** What can lie under a pad's text: its face, the resting element over it, and the glow of a full hit. */
function grounds(theme: Theme, pad: string): string[] {
    const bottom = readThemeToken(theme, '--pad-face-bottom');
    const line = lineColour(theme, pad);
    return [
        ...faces(theme),
        mix(line, bottom, REST_STRENGTH),
        mix(line, bottom, GLOW_AT_ENGINE * share(theme, '--pad-glow-share')),
    ];
}

function worst(ratios: number[]): number {
    return Math.min(...ratios);
}

describe.each(THEMES)('%s Toaster pads', (theme) => {
    it.each(['--color-text-primary', '--color-text-secondary', '--color-text-tertiary'])(
        'keeps %s at 4.5:1 or better on a pad of every colour, at rest and struck',
        (token) => {
            const text = readThemeToken(theme, token);
            for (const pad of PAD_COLORS) {
                const ratio = worst(grounds(theme, pad).map((ground) => contrastRatio(text, ground)));
                expect(ratio, pad).toBeGreaterThanOrEqual(4.5);
            }
        }
    );

    it("keeps a pad's coloured text at 4.5:1 or better, at rest and struck", () => {
        for (const pad of PAD_COLORS) {
            const text = derived(theme, pad, '--pad-text');
            const ratio = worst(grounds(theme, pad).map((ground) => contrastRatio(text, ground)));
            expect(ratio, pad).toBeGreaterThanOrEqual(4.5);
        }
    });

    it("keeps the chosen edge at 3:1 or better on both ends of every pad's face, no brighter than needed", () => {
        const ratios = PAD_COLORS.map((pad) =>
            worst(faces(theme).map((face) => contrastRatio(derived(theme, pad, '--pad-edge'), face)))
        );

        expect(worst(ratios)).toBeGreaterThanOrEqual(3);
        expect(worst(ratios)).toBeLessThan(3.1);
    });
});
