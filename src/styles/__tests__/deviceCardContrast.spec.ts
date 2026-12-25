import { describe, expect, it } from 'vitest';

import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { type DeviceArtId } from '#/modules/ContentBrowser/presentations/components/Sidebar/deviceArt';
import { CARD_FOCUS_BAND_CLASS_NAME } from '#/modules/ContentBrowser/presentations/components/Sidebar/InstrumentCard';

import { contrastRatio, mixInOklab, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

// Every device a browser card can show. The record must name each DeviceArtId, so a new device fails type
// checking until it is listed here and its contrast is checked.
const LISTED_DEVICES: Record<DeviceArtId, true> = {
    fermenter: true,
    toaster: true,
    levain: true,
    crumbs: true,
    'grand-boule': true,
    'dutch-oven': true,
    gluten: true,
    grinder: true,
    bacteria: true,
    crust: true,
    proof: true,
    yeast: true,
    scoring: true,
};

// Its keys are the device ids, and the record above guarantees they cover DeviceArtId.
const DEVICE_IDS = Object.keys(LISTED_DEVICES) as DeviceArtId[];

/**
 * The grounds a card's name, kind and art sit on, at rest and pointed at. The card's gradient runs from the
 * device tint at its centre to the floor at its edge, so the text is checked on both the floor and the full tint.
 */
function cardGrounds(theme: Theme, device: string): { rest: string[]; pointedAt: string[] } {
    const floor = readThemeToken(theme, '--color-card-floor');
    const floorHover = readThemeToken(theme, '--color-card-floor-hover');
    const colour = readThemeToken(theme, `--color-device-${device}`);
    const tint = Number.parseFloat(readThemeToken(theme, '--card-tint')) / 100;
    const tintHover = Number.parseFloat(readThemeToken(theme, '--card-tint-hover')) / 100;

    return {
        rest: [floor, mixInOklab(colour, floor, tint)],
        pointedAt: [floorHover, mixInOklab(colour, floorHover, tintHover)],
    };
}

/** The colour token the focus row class draws its outline in, read from the `outline-<colour>` it names. */
function focusLineToken(): string {
    const colour = /focus-visible:outline-(?!\d)([\w-]+)/u.exec(FOCUS_ROW_CLASS_NAME)?.[1];
    if (colour === undefined) {
        throw new Error(`FOCUS_ROW_CLASS_NAME names no outline colour: ${FOCUS_ROW_CLASS_NAME}`);
    }
    return `--color-${colour}`;
}

/** The inset band a focused card paints under its ring: its width in px and the colour token it is drawn in. */
function focusBand(): { width: number; token: string } {
    const match = /focus-visible:shadow-\[inset_0_0_0_(\d+)px_var\((--[\w-]+)\),/u.exec(CARD_FOCUS_BAND_CLASS_NAME);
    if (match === null) {
        throw new Error(`The focused card paints no band under its ring: ${CARD_FOCUS_BAND_CLASS_NAME}`);
    }
    const [, width = '', token = ''] = match;
    return { width: Number(width), token };
}

/** The lowest contrast of `foreground` over every ground the card can show it on. */
function lowestRatio(foreground: string, grounds: string[]): number {
    return Math.min(...grounds.map((ground) => contrastRatio(foreground, ground)));
}

describe('browser device cards', () => {
    it.each(THEMES)('keeps every device name at 4.5:1 on its card in %s', (theme) => {
        const name = readThemeToken(theme, '--color-text-primary');
        const shortfalls = DEVICE_IDS.flatMap((device) => {
            const { rest, pointedAt } = cardGrounds(theme, device);
            return [lowestRatio(name, rest), lowestRatio(name, pointedAt)]
                .filter((ratio) => ratio < 4.5)
                .map((ratio) => `${device} ${ratio.toFixed(2)}`);
        });

        expect(shortfalls).toEqual([]);
    });

    it.each(THEMES)('keeps every device kind at 4.5:1 on its card in %s', (theme) => {
        const share = Number.parseFloat(readThemeToken(theme, '--card-kind-share')) / 100;
        const shortfalls = DEVICE_IDS.flatMap((device) => {
            const kind = mixInOklab(readThemeToken(theme, `--color-device-${device}`), '#000000', share);
            const { rest, pointedAt } = cardGrounds(theme, device);
            return [lowestRatio(kind, rest), lowestRatio(kind, pointedAt)]
                .filter((ratio) => ratio < 4.5)
                .map((ratio) => `${device} ${ratio.toFixed(2)}`);
        });

        expect(shortfalls).toEqual([]);
    });

    it.each(THEMES)('draws the focus ring at 3:1 on the 3px card floor band beneath it in %s', (theme) => {
        const band = focusBand();
        const ratio = contrastRatio(readThemeToken(theme, focusLineToken()), readThemeToken(theme, band.token));

        expect(band.width).toBeGreaterThanOrEqual(3);
        expect(ratio).toBeGreaterThanOrEqual(3);
    });

    it.each(THEMES)('tints a pointed-at device card more strongly than a resting one in %s', (theme) => {
        const rest = Number.parseFloat(readThemeToken(theme, '--card-tint'));
        const pointedAt = Number.parseFloat(readThemeToken(theme, '--card-tint-hover'));

        expect(pointedAt).toBeGreaterThan(rest);
    });

    it.each(THEMES)('keeps the full-strength art strokes at 3:1 on their card in %s', (theme) => {
        const shortfalls = DEVICE_IDS.flatMap((device) => {
            const art = readThemeToken(theme, `--color-device-${device}`);
            const { rest, pointedAt } = cardGrounds(theme, device);
            return [lowestRatio(art, rest), lowestRatio(art, pointedAt)]
                .filter((ratio) => ratio < 3)
                .map((ratio) => `${device} ${ratio.toFixed(2)}`);
        });

        expect(shortfalls).toEqual([]);
    });
});
