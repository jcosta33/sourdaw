import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const DEFAULT_PIXELS_PER_BEAT = 12;
const ZOOM_STEP_PER_PRESS = 4;
const MINIMAP_ARROW_BEATS = 4;
/** The marker is added at this beat, on the fresh project's unscrolled ruler. */
const MARKER_BEAT = 20;

const playheadBeats = async (page: import('@playwright/test').Page): Promise<number> => {
    const text = (await page.getByTestId('transport-playhead').textContent()) ?? '';
    const match = /^\D*(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
    if (match === null) {
        throw new Error(`playhead readout is not bar.beat.tick: "${text.trim()}"`);
    }
    const [, bar, beat, tick] = match;
    return (Number(bar) - 1) * 4 + (Number(beat) - 1) + Number(tick) / 480;
};

const expectPlayheadNear = async (page: import('@playwright/test').Page, expectedBeats: number): Promise<void> => {
    await expect.poll(async () => Math.abs((await playheadBeats(page)) - expectedBeats)).toBeLessThan(0.25);
};

/** How far the pole's left edge sits from where beat times pixels less scroll puts it. */
const poleOffset = async (
    page: import('@playwright/test').Page,
    pixelsPerBeat: number,
    scrollX: number
): Promise<number> => {
    const ruler = await page.getByLabel('Beat ruler').boundingBox();
    const pole = await page.getByRole('group', { name: 'Timeline markers' }).getByTestId('marker-pole').boundingBox();
    if (!ruler || !pole) {
        throw new Error('the ruler and the marker pole must both be laid out');
    }
    return Math.abs(pole.x - ruler.x - (MARKER_BEAT * pixelsPerBeat - scrollX));
};

/** How far below the ruler's top the flag's cloth starts. */
const clothDrop = async (page: import('@playwright/test').Page): Promise<number> => {
    const ruler = await page.getByLabel('Beat ruler').boundingBox();
    const cloth = await page.getByTestId('marker-cloth').boundingBox();
    if (!ruler || !cloth) {
        throw new Error('the ruler and the marker cloth must both be laid out');
    }
    return cloth.y - ruler.y;
};

test.describe('Marker flags on the beat ruler', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.keyboard.press(`${MOD}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();

        await page
            .getByLabel('Beat ruler')
            .click({ button: 'right', position: { x: MARKER_BEAT * DEFAULT_PIXELS_PER_BEAT + 2, y: 15 } });
        await page.getByRole('button', { name: `Add Marker at Beat ${String(MARKER_BEAT)}` }).click();
        await expect(page.getByRole('button', { name: /^New Marker, bar 6, beat 1/ })).toBeVisible();
    });

    test('A pole stands on its beat at two zooms, scrolled and not, clear of the loop line', async ({ page }) => {
        const zoomed = DEFAULT_PIXELS_PER_BEAT + 2 * ZOOM_STEP_PER_PRESS;
        await expect.poll(() => poleOffset(page, DEFAULT_PIXELS_PER_BEAT, 0)).toBeLessThanOrEqual(1);

        await page.getByLabel('Timeline editor surface').click();
        await page.keyboard.press('=');
        await page.keyboard.press('=');
        await expect.poll(() => poleOffset(page, zoomed, 0)).toBeLessThanOrEqual(1);

        const minimap = page.getByRole('slider', { name: /^Timeline minimap/ });
        await minimap.focus();
        await page.keyboard.press('ArrowRight');
        const scrolled = MINIMAP_ARROW_BEATS * zoomed;
        await expect.poll(() => poleOffset(page, zoomed, scrolled)).toBeLessThanOrEqual(1);

        await page.getByLabel('Timeline editor surface').click();
        await page.keyboard.press('-');
        await page.keyboard.press('-');
        await expect.poll(() => poleOffset(page, DEFAULT_PIXELS_PER_BEAT, scrolled)).toBeLessThanOrEqual(1);

        // The loop line covers 3px to 5px of the ruler at either height. A ruler with nothing else in the
        // header is 32px and drops its content by 5px, so the cloth starts at 12px.
        await expect.poll(async () => (await page.getByLabel('Beat ruler').boundingBox())?.height).toBeCloseTo(32, 0);
        await expect.poll(() => clothDrop(page)).toBeCloseTo(12, 0);

        // A section ends that: the ruler is 22px and the cloth starts at 7px.
        await page.getByLabel('Beat ruler').click({ button: 'right', position: { x: 50, y: 10 } });
        await page.getByRole('button', { name: /^Add Section at Beat \d+$/ }).click();
        await expect(page.getByRole('region', { name: 'Arrangement sections' })).toBeVisible();
        await expect.poll(async () => (await page.getByLabel('Beat ruler').boundingBox())?.height).toBeCloseTo(22, 0);
        await expect.poll(() => clothDrop(page)).toBeCloseTo(7, 0);
    });

    test('A click on a flag leaves the playhead, and a click beside it moves it', async ({ page }) => {
        const ruler = page.getByLabel('Beat ruler');
        await ruler.click({ position: { x: 7 * DEFAULT_PIXELS_PER_BEAT, y: 15 } });
        await expectPlayheadNear(page, 7);

        const flag = page.getByRole('button', { name: /^New Marker, bar 6/ });
        const nameField = page.getByRole('textbox', { name: 'Marker name' });
        await flag.click();
        // A later sign than the click: had it sought, the readout would have been due by now.
        await flag.dblclick();
        await expect(nameField).toBeVisible();
        await page.keyboard.press('Escape');
        await expectPlayheadNear(page, 7);

        // The name is drawn on the canvas right of the cloth, and the button reaches over it.
        const rulerBox = await ruler.boundingBox();
        if (!rulerBox) {
            throw new Error('the ruler must be laid out');
        }
        const nameX = (pixelsPerBeat: number) => rulerBox.x + MARKER_BEAT * pixelsPerBeat + 30;
        // At this zoom the name does not fit before bar 7, so it is left out and a click there seeks.
        await page.mouse.click(nameX(DEFAULT_PIXELS_PER_BEAT), rulerBox.y + 19);
        await expectPlayheadNear(page, MARKER_BEAT + 30 / DEFAULT_PIXELS_PER_BEAT);

        // The name starts 22px right of the pole and needs 4px before bar 7's line, four beats on: at
        // 28px a beat that leaves it 86px, room for its 60 to 70px in another font too.
        const zoomPresses = 4;
        const zoomed = DEFAULT_PIXELS_PER_BEAT + zoomPresses * ZOOM_STEP_PER_PRESS;
        await page.getByLabel('Timeline editor surface').click();
        for (let press = 0; press < zoomPresses; press += 1) {
            await page.keyboard.press('=');
        }
        await expect.poll(() => poleOffset(page, zoomed, 0)).toBeLessThanOrEqual(1);

        // Zoomed, the marker lies past the ruler's right edge, so the view is scrolled to it.
        await page.getByRole('slider', { name: /^Timeline minimap/ }).focus();
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('ArrowRight');
        const scrolled = 2 * MINIMAP_ARROW_BEATS * zoomed;
        await expect.poll(() => poleOffset(page, zoomed, scrolled)).toBeLessThanOrEqual(1);
        // The click that focused the surface may have sought, so the playhead is put back here.
        await ruler.click({ position: { x: 10 * zoomed - scrolled, y: 15 } });
        await expectPlayheadNear(page, 10);

        const onName = { x: nameX(zoomed) - scrolled, y: rulerBox.y + 19 };
        // The name starts 22px right of the pole and runs for up to 70px.
        const nameEnd = MARKER_BEAT * zoomed - scrolled + 22 + 70;
        if (onName.x >= rulerBox.x + rulerBox.width || nameEnd > rulerBox.width) {
            throw new Error(
                `the marker name ends ${String(nameEnd)}px into a ruler only ${String(rulerBox.width)}px wide`
            );
        }
        await page.mouse.click(onName.x, onName.y);
        await page.mouse.dblclick(onName.x, onName.y);
        await expect(nameField).toBeVisible();
        await page.keyboard.press('Escape');
        await expectPlayheadNear(page, 10);

        await ruler.click({ position: { x: 16 * zoomed - scrolled, y: 15 } });
        await expectPlayheadNear(page, 16);
    });

    test('A press on the overview closes an open ruler menu and scrolls the view', async ({ page }) => {
        const addHere = page.getByRole('button', { name: /^Add Marker at Beat/ });
        const minimap = page.getByRole('slider', { name: /^Timeline minimap/ });
        await page.getByLabel('Beat ruler').click({ button: 'right', position: { x: 60, y: 15 } });
        await expect(addHere).toBeVisible();
        await expect(minimap).toHaveAttribute('aria-valuenow', '0');
        const strip = await minimap.boundingBox();
        if (!strip) {
            throw new Error('the overview must be laid out');
        }

        // Far right of the view's frame, which rests at the strip's left end.
        await page.mouse.click(strip.x + strip.width * 0.9, strip.y + strip.height / 2);

        await expect(addHere).toHaveCount(0);
        await expect(minimap).not.toHaveAttribute('aria-valuenow', '0');
        await expect(minimap).not.toBeFocused();
        expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('');
    });

    test('The name field covers the flags that follow it', async ({ page }) => {
        const nextBeat = MARKER_BEAT + 4;
        await page
            .getByLabel('Beat ruler')
            .click({ button: 'right', position: { x: nextBeat * DEFAULT_PIXELS_PER_BEAT + 2, y: 15 } });
        await page.getByRole('button', { name: `Add Marker at Beat ${String(nextBeat)}` }).click();
        const next = page.getByRole('button', { name: /^New Marker, bar 7, beat 1/ });
        const nextBox = await next.boundingBox();
        if (!nextBox) {
            throw new Error('the following flag must be laid out');
        }

        await page.getByRole('button', { name: /^New Marker, bar 6/ }).dblclick();
        await expect(page.getByRole('textbox', { name: 'Marker name' })).toBeVisible();

        const onTop = await page.evaluate(
            ([x, y]) => document.elementFromPoint(x, y)?.getAttribute('aria-label') ?? null,
            [nextBox.x + nextBox.width / 2, nextBox.y + nextBox.height / 2] as const
        );
        expect(onTop).toBe('Marker name');
    });

    test('A focused flag moves by a beat from the keyboard, and undo puts it back', async ({ page }) => {
        const flag = page.getByRole('button', { name: /^New Marker, bar/ });
        await flag.focus();

        await page.keyboard.press('Alt+ArrowRight');
        await expect(flag).toHaveAccessibleName('New Marker, bar 6, beat 2');
        await expect(page.getByRole('status').filter({ hasText: 'New Marker moved to bar 6, beat 2' })).toHaveCount(1);

        await page.keyboard.press(`${MOD}+z`);
        await expect(flag).toHaveAccessibleName('New Marker, bar 6, beat 1');
    });
});
