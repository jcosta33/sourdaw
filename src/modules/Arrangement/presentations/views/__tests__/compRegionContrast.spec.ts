import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken } from '#/styles/testing/themeTokens';

const takeLanesSource = readFileSync(
    resolve(process.cwd(), 'src/modules/Arrangement/presentations/views/TakeLanesView.tsx'),
    'utf8'
);

const SHEET_TOKENS = ['--color-surface-base', '--surface-default', '--surface-plate-top'] as const;

function classPart(pattern: RegExp, source: string): string {
    const part = pattern.exec(source)?.[1];
    if (part === undefined) {
        throw new Error(`TakeLanesView has no class matching ${pattern.source}`);
    }
    return part;
}

const regionClass = classPart(/className="(absolute top-0 bottom-0 [^"]*)"/u, takeLanesSource);
const stripClass = classPart(/className="([^"]*)"\s+aria-label="Active comp regions"/u, takeLanesSource);

const light = (token: string): string => readThemeToken('light', token);

const stripStrength = Number(classPart(/\bbg-black\/(\d+)\b/u, stripClass)) / 100;
const fillColour = light(classPart(/\bbg-\[var\((--[\w-]+)\)\]\/\d+/u, regionClass));
const fillStrength = Number(classPart(/\bbg-\[var\(--[\w-]+\)\]\/(\d+)/u, regionClass)) / 100;
const edgeColour = light(classPart(/\bborder-\[var\((--[\w-]+)\)\]\/\d+/u, regionClass));
const edgeStrength = Number(classPart(/\bborder-\[var\(--[\w-]+\)\]\/(\d+)/u, regionClass)) / 100;
const nameColour = light(classPart(/\btext-\[var\((--[\w-]+)\)\]/u, regionClass));

describe.each(SHEET_TOKENS)('comp region on %s in the light theme', (sheetToken) => {
    const strip = mix('#000000', light(sheetToken), stripStrength);
    const fill = mix(fillColour, strip, fillStrength);

    it('keeps its edge at 3:1 or better against the strip', () => {
        // The background runs under the border, so the edge is painted over the fill.
        const edge = mix(edgeColour, fill, edgeStrength);

        expect(contrastRatio(edge, strip)).toBeGreaterThanOrEqual(3);
    });

    it('keeps its name at 4.5:1 or better on the fill', () => {
        expect(contrastRatio(nameColour, fill)).toBeGreaterThanOrEqual(4.5);
    });
});
