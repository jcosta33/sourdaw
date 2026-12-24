import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import { chromaOf, readThemeToken, withLightnessAndChroma } from '../testing/themeTokens';

// Chroma is measured on the clipped colour: sRGB holds less of it for some hues than for others.
const MOST_SPREAD = 0.015;
const MOST_CHROMA = 0.125;

const STRENGTHS = Array.from({ length: 101 }, (_unused, index) => index / 100);

const token = (name: string): number => Number(readThemeToken('dark', `--pad-step-${name}`));

describe('dark Toaster pattern step strength', () => {
    it.each(['top', 'bottom'])('looks equally strong on every pad, and never loud, at the %s of the fill', (end) => {
        const uneven = STRENGTHS.flatMap((strength) => {
            const chromas = PAD_COLORS.map((pad) =>
                chromaOf(
                    withLightnessAndChroma(
                        pad,
                        token(`${end}-l`) + token(`${end}-l-rise`) * strength,
                        token('chroma') + token('chroma-rise') * strength
                    )
                )
            );
            const spread = Math.max(...chromas) - Math.min(...chromas);
            const loudest = Math.max(...chromas);

            if (spread > MOST_SPREAD || loudest > MOST_CHROMA) {
                return [`velocity ${strength}: spread ${spread.toFixed(4)}, loudest ${loudest.toFixed(4)}`];
            }
            return [];
        });

        expect(uneven).toEqual([]);
    });
});
