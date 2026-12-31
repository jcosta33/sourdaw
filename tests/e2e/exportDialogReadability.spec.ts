import { expect, test } from './e2eTest';
import { launch_new_project, PREFERENCES_STORAGE_KEY, setupWorkspace } from './e2eUtils';

import type { Locator, Page } from '@playwright/test';

const MINIMUM_CONTRAST = 4.5;
const GEOMETRY_TOLERANCE = 0.5;
const HIDE_GLYPH_PAINT = '* { -webkit-text-fill-color: transparent !important; }';
const DISABLE_MOTION = '*, *::before, *::after { transition: none !important; animation: none !important; }';

const FORMATS = [
    { id: 'wav', label: 'WAV' },
    { id: 'mp3', label: 'MP3' },
    { id: 'flac', label: 'FLAC' },
    { id: 'ogg', label: 'Ogg Vorbis' },
    { id: 'opus', label: 'Opus' },
] as const;
/** From this width the five formats stand in one row. */
const ONE_ROW_VIEWPORT_WIDTH = 1280;

const THEMES = ['light', 'dark'] as const;
const VIEWPORTS = [
    { width: 1500, height: 940 },
    { width: 1280, height: 800 },
    { width: 420, height: 800 },
] as const;

type Theme = (typeof THEMES)[number];
type Viewport = (typeof VIEWPORTS)[number];
type Format = (typeof FORMATS)[number];

type Rectangle = { left: number; top: number; right: number; bottom: number; width: number; height: number };

type TileTextGeometry = {
    text: string;
    rectangle: Rectangle;
    scrollWidth: number;
    clientWidth: number;
    scrollHeight: number;
    clientHeight: number;
};

type TileGeometry = { id: string; rectangle: Rectangle; texts: TileTextGeometry[] };

type ContrastSample = { name: string; label: number };

function relativeLuminance(red: number, green: number, blue: number): number {
    const linear = (channel: number): number => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

function contrastRatio(first: number, second: number): number {
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function minimumPaintedContrast(pixels: number[], ink: number[]): number {
    const [red, green, blue, alpha] = ink;
    const opacity = alpha / 255;
    const composite = (inkChannel: number, backdrop: number): number => inkChannel * opacity + backdrop * (1 - opacity);
    let minimum = Infinity;
    for (let index = 0; index < pixels.length; index += 4) {
        const backdropLuminance = relativeLuminance(pixels[index], pixels[index + 1], pixels[index + 2]);
        const inkLuminance = relativeLuminance(
            composite(red, pixels[index]),
            composite(green, pixels[index + 1]),
            composite(blue, pixels[index + 2])
        );
        minimum = Math.min(minimum, contrastRatio(inkLuminance, backdropLuminance));
    }
    return minimum;
}

/** Compare the composited text ink against every painted backdrop pixel in the PNG. */
async function readPaintedContrast(page: Page, png: Buffer, textColor: string): Promise<number> {
    const measured = await page.evaluate(
        async ({ pngBase64, foreground }: { pngBase64: string; foreground: string }) => {
            const bytes = Uint8Array.from(atob(pngBase64), (character) => character.charCodeAt(0));
            const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
            const canvas = document.createElement('canvas');
            canvas.width = image.width;
            canvas.height = image.height;
            const context = canvas.getContext('2d', { willReadFrequently: true });
            if (context === null) {
                throw new Error('Could not read the rendered export dialog pixels');
            }
            // Parse the computed text color into RGBA through the canvas so any CSS color syntax maps consistently.
            context.fillStyle = foreground;
            context.fillRect(0, 0, 1, 1);
            const ink = Array.from(context.getImageData(0, 0, 1, 1).data);
            context.clearRect(0, 0, 1, 1);
            context.drawImage(image, 0, 0);
            image.close();
            return {
                pixels: Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data),
                ink,
            };
        },
        { pngBase64: png.toString('base64'), foreground: textColor }
    );
    return minimumPaintedContrast(measured.pixels, measured.ink);
}

async function minimumTextContrast(locator: Locator): Promise<number> {
    const textColor = await locator.evaluate((element) => getComputedStyle(element).color);
    const png = await locator.screenshot({ animations: 'disabled', style: HIDE_GLYPH_PAINT });
    return readPaintedContrast(locator.page(), png, textColor);
}

/** The export CTA is wider than its label, so clip the measured text node through its DOM Range. */
async function minimumExportStartTextContrast(dialog: Locator): Promise<number> {
    const start = dialog.getByTestId('export-start');
    await start.scrollIntoViewIfNeeded();
    const text = await start.evaluate((element) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node !== null && !(node.textContent ?? '').includes('Export')) {
            node = walker.nextNode();
        }
        if (node === null) {
            throw new Error('Export button text node missing');
        }
        const range = document.createRange();
        range.selectNodeContents(node);
        const rectangle = range.getBoundingClientRect();
        return {
            box: { x: rectangle.x, y: rectangle.y, width: rectangle.width, height: rectangle.height },
            color: getComputedStyle(node.parentElement ?? element).color,
        };
    });
    const clip = {
        x: Math.max(0, Math.floor(text.box.x)),
        y: Math.max(0, Math.floor(text.box.y)),
        width: Math.max(1, Math.ceil(text.box.x + text.box.width) - Math.floor(text.box.x)),
        height: Math.max(1, Math.ceil(text.box.y + text.box.height) - Math.floor(text.box.y)),
    };
    const png = await dialog.page().screenshot({
        clip,
        animations: 'disabled',
        style: '[data-testid="export-start"] { -webkit-text-fill-color: transparent !important; }',
    });
    return readPaintedContrast(dialog.page(), png, text.color);
}

async function readFormatGeometry(dialog: Locator, formats: readonly Format[]): Promise<TileGeometry[]> {
    const expected = formats.map((format) => ({
        id: `export-format-${format.id}`,
        label: format.label,
    }));
    return dialog.evaluate((dialogElement, expectedTiles) => {
        const toRectangle = (rectangle: DOMRect): Rectangle => ({
            left: rectangle.left,
            top: rectangle.top,
            right: rectangle.right,
            bottom: rectangle.bottom,
            width: rectangle.width,
            height: rectangle.height,
        });
        const toTextGeometry = (child: HTMLElement): TileTextGeometry => ({
            text: child.textContent,
            rectangle: toRectangle(child.getBoundingClientRect()),
            scrollWidth: child.scrollWidth,
            clientWidth: child.clientWidth,
            scrollHeight: child.scrollHeight,
            clientHeight: child.clientHeight,
        });
        const ownText = (element: HTMLElement): string =>
            Array.from(element.childNodes)
                .filter((node) => node.nodeType === Node.TEXT_NODE)
                .map((node) => node.textContent ?? '')
                .join('')
                .trim();

        return expectedTiles.map((format) => {
            const tile = dialogElement.querySelector(`[data-testid="${format.id}"]`)?.closest('label') ?? null;
            if (tile === null) {
                throw new Error(`${format.id} tile is missing`);
            }
            const findText = (text: string): HTMLElement => {
                const match = Array.from(tile.querySelectorAll<HTMLElement>('*')).find(
                    (element) => ownText(element) === text
                );
                if (match === undefined) {
                    throw new Error(`${format.id} tile has no text "${text}"`);
                }
                return match;
            };
            return {
                id: format.id,
                rectangle: toRectangle(tile.getBoundingClientRect()),
                texts: [toTextGeometry(findText(format.label))],
            };
        });
    }, expected);
}

async function scrollFormatsIntoView(dialog: Locator): Promise<void> {
    await dialog.getByRole('group', { name: 'Format', exact: true }).evaluate((element) => {
        (element.closest('section') ?? element).scrollIntoView({ block: 'center' });
    });
    await dialog
        .page()
        .evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        );
}

async function openExportDialog(page: Page, theme: Theme, viewport: Viewport): Promise<Locator> {
    await page.setViewportSize(viewport);
    expect(page.viewportSize()).toEqual(viewport);
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
    });
    await launch_new_project(page);
    await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+E' : 'Control+Shift+E');
    const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await page.addStyleTag({ content: DISABLE_MOTION });
    return dialog;
}

for (const height of [800, 400]) {
    test(`Export types keep their labels at 360x${String(height)}`, async ({ page }) => {
        // Opened at the narrowest listed size first: the project is launched at a width the launch screen is made for.
        const dialog = await openExportDialog(page, 'dark', { width: 420, height: 800 });
        await page.setViewportSize({ width: 360, height });
        const names = ['Mixdown', 'Stems', 'Render to clip'];
        const frame = await dialog.evaluate((element) => {
            const { left, right } = element.getBoundingClientRect();
            return { left, right };
        });

        const keys = await Promise.all(
            names.map((name) =>
                dialog.getByRole('radio', { name, exact: true }).evaluate((element) => {
                    const { left, right, top, bottom } = element.getBoundingClientRect();
                    const clipped = element.scrollWidth > element.clientWidth + 1;
                    return { left, right, top, bottom, clipped };
                })
            )
        );

        expect(keys.map((key) => key.clipped)).toEqual([false, false, false]);
        for (const [index, key] of keys.entries()) {
            expect(key.left).toBeGreaterThanOrEqual(frame.left - GEOMETRY_TOLERANCE);
            expect(key.right).toBeLessThanOrEqual(frame.right + GEOMETRY_TOLERANCE);
            for (const later of keys.slice(index + 1)) {
                const beside = key.right <= later.left + GEOMETRY_TOLERANCE;
                const above = key.bottom <= later.top + GEOMETRY_TOLERANCE;
                expect(beside || above).toBe(true);
            }
        }
    });
}

test('The loudness and tail info keys stay inside the window at 360px width', async ({ page }) => {
    const dialog = await openExportDialog(page, 'light', { width: 420, height: 800 });
    await page.setViewportSize({ width: 360, height: 800 });
    await dialog.getByRole('radio', { name: '−14 LUFS', exact: true }).click();
    const frame = await dialog.boundingBox();
    if (frame === null) {
        throw new Error('The export dialog has no box');
    }

    for (const name of ['About Loudness', 'About tail minimum']) {
        const key = dialog.getByRole('button', { name, exact: true });
        await key.scrollIntoViewIfNeeded();
        const box = await key.boundingBox();
        if (box === null) {
            throw new Error(`${name} has no box`);
        }
        expect(box.x, name).toBeGreaterThanOrEqual(frame.x - GEOMETRY_TOLERANCE);
        expect(box.x + box.width, name).toBeLessThanOrEqual(frame.x + frame.width + GEOMETRY_TOLERANCE);
    }
});

for (const width of [360, 400, 540]) {
    test(`Format names stay on one line with their info keys at ${String(width)}px width`, async ({ page }) => {
        const dialog = await openExportDialog(page, 'light', { width: 420, height: 800 });
        await page.setViewportSize({ width, height: 800 });
        await scrollFormatsIntoView(dialog);

        const cells = await dialog.getByRole('group', { name: 'Format', exact: true }).evaluate((group) =>
            Array.from(group.children, (cell) => {
                const label = cell.querySelector('label');
                const name = label?.querySelector(':scope > span:last-child');
                if (!label || !name) {
                    throw new Error('A format cell has no named checkbox');
                }
                const info = cell.querySelector('button[aria-label^="About "]');
                return {
                    name: name.textContent,
                    nameHeight: name.getBoundingClientRect().height,
                    left: label.getBoundingClientRect().left,
                    top: label.getBoundingClientRect().top,
                    labelRight: label.getBoundingClientRect().right,
                    info: info ? info.getBoundingClientRect().toJSON() : null,
                };
            })
        );

        for (const cell of cells) {
            expect(cell.nameHeight, `${cell.name} stays on one line`).toBeLessThanOrEqual(18 + GEOMETRY_TOLERANCE);
            if (cell.info === null) {
                continue;
            }
            const ownDistance = cell.info.left - cell.labelRight;
            const next = cells.find((other) => other.left > cell.left && Math.abs(other.top - cell.top) < 1);
            if (next) {
                expect(next.left - cell.info.right, `the ${cell.name} key reads as its own`).toBeGreaterThan(
                    ownDistance * 2
                );
            }
        }
        expect(cells.filter((cell) => cell.info !== null).map((cell) => cell.name)).toEqual(['Ogg Vorbis', 'Opus']);
    });
}

for (const theme of THEMES) {
    for (const viewport of VIEWPORTS) {
        test(`Export format tiles stay contained and readable in ${theme} theme at ${viewport.width}x${viewport.height}`, async ({
            page,
        }, testInfo) => {
            const dialog = await openExportDialog(page, theme, viewport);
            const viewportLabel = `${viewport.width}x${viewport.height}`;
            const selectedSamples: ContrastSample[] = [];
            const unselectedSamples: ContrastSample[] = [];

            await scrollFormatsIntoView(dialog);

            const readFormatContrast = async (format: Format, selected: boolean): Promise<void> => {
                const box = dialog.getByTestId(`export-format-${format.id}`);
                await expect(box).toBeChecked({ checked: selected });
                const tile = dialog.locator('label').filter({ has: page.getByTestId(`export-format-${format.id}`) });
                await expect(tile.locator('span:not(:has(*))')).toHaveCount(1);
                const label = tile.getByText(format.label, { exact: true });
                await expect(label).toHaveCount(1);
                const sample: ContrastSample = {
                    name: format.label,
                    label: await minimumTextContrast(label),
                };
                if (selected) {
                    selectedSamples.push(sample);
                } else {
                    unselectedSamples.push(sample);
                }
                const state = selected ? 'selected' : 'unselected';
                expect
                    .soft(sample.label, `${theme} ${viewportLabel} ${state} ${format.label} label contrast`)
                    .toBeGreaterThanOrEqual(MINIMUM_CONTRAST);
            };

            // The default state measures the selected tile and the four unselected tiles.
            for (const format of FORMATS) {
                await readFormatContrast(format, format.id === 'wav');
            }

            for (const format of FORMATS) {
                const tile = dialog.getByTestId(`export-format-${format.id}`);
                await expect(tile).toHaveRole('checkbox');
                await expect(tile).toHaveAccessibleName(format.label);
            }

            // Reproduce the reported state: all five formats selected through the real controls.
            for (const format of FORMATS) {
                if (format.id === 'wav') {
                    continue;
                }
                const tile = dialog.getByTestId(`export-format-${format.id}`);
                await tile.click();
                await expect(tile).toBeChecked();
            }
            for (const format of FORMATS) {
                await expect(dialog.getByTestId(`export-format-${format.id}`)).toBeChecked();
            }

            await scrollFormatsIntoView(dialog);

            const dialogBox = await dialog.boundingBox();
            expect(dialogBox, 'the export dialog has a bounding box').not.toBeNull();
            if (dialogBox === null) {
                throw new Error('The export dialog has no bounding box');
            }
            expect(dialogBox.x).toBeGreaterThanOrEqual(0);
            expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(viewport.width + 0.5);
            if (viewport.width < 480) {
                expect(
                    dialogBox.width,
                    'a narrow viewport narrows the export dialog below its desktop width'
                ).toBeLessThan(480);
            }

            // Read every format tile on the page, so an extra or renamed tile fails rather than being skipped.
            const renderedTileIds = await dialog
                .page()
                .evaluate(() =>
                    Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="export-format-"]')).map(
                        (tile) => tile.dataset.testid ?? ''
                    )
                );
            expect(renderedTileIds).toEqual(FORMATS.map((format) => `export-format-${format.id}`));

            const tiles = await readFormatGeometry(dialog, FORMATS);
            expect(tiles.map((tile) => tile.id)).toEqual(FORMATS.map((format) => `export-format-${format.id}`));

            const containmentViolations: Array<{
                tile: string;
                text: string;
                left: number;
                right: number;
                top: number;
                bottom: number;
            }> = [];
            const clippingViolations: Array<{
                tile: string;
                text: string;
                scrollWidth: number;
                clientWidth: number;
                scrollHeight: number;
                clientHeight: number;
            }> = [];

            for (let index = 0; index < tiles.length; index += 1) {
                const tile = tiles[index];
                const format = FORMATS[index];
                expect(tile.texts.map((text) => text.text)).toEqual([format.label]);

                for (const text of tile.texts) {
                    const overflow = {
                        left: Math.max(0, tile.rectangle.left - text.rectangle.left),
                        right: Math.max(0, text.rectangle.right - tile.rectangle.right),
                        top: Math.max(0, tile.rectangle.top - text.rectangle.top),
                        bottom: Math.max(0, text.rectangle.bottom - tile.rectangle.bottom),
                    };
                    if (Math.max(overflow.left, overflow.right, overflow.top, overflow.bottom) > GEOMETRY_TOLERANCE) {
                        containmentViolations.push({ tile: tile.id, text: text.text, ...overflow });
                    }
                    if (text.scrollWidth > text.clientWidth + 1 || text.scrollHeight > text.clientHeight + 1) {
                        clippingViolations.push({
                            tile: tile.id,
                            text: text.text,
                            scrollWidth: text.scrollWidth,
                            clientWidth: text.clientWidth,
                            scrollHeight: text.scrollHeight,
                            clientHeight: text.clientHeight,
                        });
                    }
                }
            }

            if (viewport.width >= ONE_ROW_VIEWPORT_WIDTH) {
                const heading = await dialog.getByRole('heading', { name: 'Delivery targets' }).boundingBox();
                if (heading === null) {
                    throw new Error('The export dialog has no Delivery targets heading box');
                }
                for (const tile of tiles) {
                    expect
                        .soft(
                            Math.abs(tile.texts[0].rectangle.top - heading.y),
                            `${theme} ${viewportLabel}: ${tile.id} stands on the Delivery targets line`
                        )
                        .toBeLessThanOrEqual(GEOMETRY_TOLERANCE);
                }
                const gaps = await dialog.getByRole('group', { name: 'Format', exact: true }).evaluate((group) => {
                    const cells = Array.from(group.children, (cell) => cell.getBoundingClientRect());
                    return cells.slice(1).map((cell, index) => cell.left - cells[index].right);
                });
                expect
                    .soft(
                        Math.max(...gaps) - Math.min(...gaps),
                        `${theme} ${viewportLabel}: the formats are evenly spaced`
                    )
                    .toBeLessThanOrEqual(1);
            }

            const overlapViolations: Array<{
                first: string;
                second: string;
                width: number;
                height: number;
                area: number;
            }> = [];
            for (let firstIndex = 0; firstIndex < tiles.length; firstIndex += 1) {
                for (let secondIndex = firstIndex + 1; secondIndex < tiles.length; secondIndex += 1) {
                    const first = tiles[firstIndex];
                    const second = tiles[secondIndex];
                    for (const firstText of first.texts) {
                        for (const secondText of second.texts) {
                            const width =
                                Math.min(firstText.rectangle.right, secondText.rectangle.right) -
                                Math.max(firstText.rectangle.left, secondText.rectangle.left);
                            const height =
                                Math.min(firstText.rectangle.bottom, secondText.rectangle.bottom) -
                                Math.max(firstText.rectangle.top, secondText.rectangle.top);
                            if (width > GEOMETRY_TOLERANCE && height > GEOMETRY_TOLERANCE) {
                                overlapViolations.push({
                                    first: `${first.id} / ${firstText.text}`,
                                    second: `${second.id} / ${secondText.text}`,
                                    width,
                                    height,
                                    area: width * height,
                                });
                            }
                        }
                    }
                }
            }

            expect
                .soft(
                    containmentViolations,
                    `${theme} ${viewportLabel}: every format label rect stays inside its own tile`
                )
                .toEqual([]);
            expect
                .soft(clippingViolations, `${theme} ${viewportLabel}: format text is wrapped, not clipped`)
                .toEqual([]);
            expect
                .soft(overlapViolations, `${theme} ${viewportLabel}: no format text intersects another tile's text`)
                .toEqual([]);

            for (const format of FORMATS) {
                await readFormatContrast(format, true);
            }

            const start = dialog.getByTestId('export-start');
            await expect(start).toBeEnabled();
            await expect(start).toHaveRole('button');
            await expect(start).toHaveAccessibleName(/Export mixdown/);
            const startContrast = await minimumExportStartTextContrast(dialog);
            expect
                .soft(startContrast, `${theme} ${viewportLabel}: enabled Export mixdown text contrast`)
                .toBeGreaterThanOrEqual(MINIMUM_CONTRAST);

            const minimumOf = (samples: ContrastSample[]): number => Math.min(...samples.map((sample) => sample.label));
            console.log(
                `[export-dialog-readability] ${theme} ${viewportLabel}: selected format text min ${minimumOf(selectedSamples).toFixed(2)}:1; unselected format text min ${minimumOf(unselectedSamples).toFixed(2)}:1; enabled Export mixdown text min ${startContrast.toFixed(2)}:1`
            );
            await testInfo.attach('export-dialog-readability.json', {
                body: JSON.stringify(
                    { theme, viewport, selectedSamples, unselectedSamples, exportStartContrast: startContrast },
                    null,
                    2
                ),
                contentType: 'application/json',
            });
        });
    }
}
