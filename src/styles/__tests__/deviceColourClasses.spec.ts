/**
 * The device colour a browser card reads. Tailwind emits a `@theme` token only for a class it can see spelled out
 * in a source file, and the card builds its token name at run time, so the card names each device's class literally.
 *
 * Each device's token is built from its id here, so this spec never spells a variable name.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { type DeviceArtId } from '#/modules/ContentBrowser/presentations/components/Sidebar/deviceArt';
import { DEVICE_COLOUR_CLASS_NAME } from '#/modules/ContentBrowser/presentations/components/Sidebar/InstrumentCard';

import { darkDeclarations, lightDeclarations } from '../testing/themeTokens';

const cardSource = readFileSync(
    resolve(process.cwd(), 'src/modules/ContentBrowser/presentations/components/Sidebar/InstrumentCard.tsx'),
    'utf8'
);

const DEVICE_IDS = Object.keys(DEVICE_COLOUR_CLASS_NAME) as DeviceArtId[];

const tokenName = (id: DeviceArtId): string => `--color-device-${id}`;

describe('device colour classes', () => {
    it.each(DEVICE_IDS)('name the %s device colour class literally in the card source', (id) => {
        expect(cardSource).toContain(`[--d:var(${tokenName(id)})]`);
    });

    it.each(DEVICE_IDS)('map the %s device to its own colour class', (id) => {
        expect(DEVICE_COLOUR_CLASS_NAME[id]).toBe(`[--d:var(${tokenName(id)})]`);
    });

    it.each(DEVICE_IDS)('declare the colour token of the %s device in the dark theme', (id) => {
        expect(darkDeclarations.get(tokenName(id))).toBeTruthy();
    });

    it.each(DEVICE_IDS)('declare the colour token of the %s device in the light theme', (id) => {
        expect(lightDeclarations.get(tokenName(id))).toBeTruthy();
    });
});
