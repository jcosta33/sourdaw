import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import { hueOf, readThemeToken, THEMES, withLightnessAndChroma } from '../testing/themeTokens';

// A step asks for its pad's hue, but sRGB clips the colours it cannot show, which turns them.
const MOST_DEGREES = 15;

const STRENGTHS = Array.from({ length: 101 }, (_unused, index) => index / 100);

/** The shorter way round between two hues, in degrees. */
function hueDistance(first: string, second: string): number {
    const apart = Math.abs(hueOf(first) - hueOf(second));
    return Math.min(apart, 360 - apart);
}

describe.each(THEMES)('%s Toaster pattern step hues', (theme) => {
    const token = (name: string): number => Number(readThemeToken(theme, `--pad-step-${name}`));

    it("keeps every pad's fill within 15 degrees of its pad's hue at every velocity", () => {
        const strayed = PAD_COLORS.flatMap((pad) =>
            STRENGTHS.flatMap((strength) =>
                ['top', 'bottom'].flatMap((end) => {
                    const fill = withLightnessAndChroma(
                        pad,
                        token(`${end}-l`) + token(`${end}-l-rise`) * strength,
                        token('chroma') + token('chroma-rise') * strength
                    );
                    const degrees = hueDistance(pad, fill);

                    return degrees > MOST_DEGREES ? [`${pad} ${end} ${strength}: ${degrees.toFixed(1)}`] : [];
                })
            )
        );

        expect(strayed).toEqual([]);
    });
});
