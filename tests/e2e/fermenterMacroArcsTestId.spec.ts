import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, PREFERENCES_STORAGE_KEY, setupWorkspace } from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;
type Theme = 'dark' | 'light';

const THEMES: readonly Theme[] = ['dark', 'light'];

/** The arc stands this far outside the dial and is this thick. */
const ARC_OFFSET = 5;
const ARC_THICKNESS = 2;

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function knob(page: Page, name: string): Locator {
    return fermenter(page).getByRole('slider', { name, exact: true });
}

function arcOf(slider: Locator): Locator {
    return slider.locator('[data-knob-reach]');
}

async function box(locator: Locator): Promise<{ left: number; top: number; width: number; height: number }> {
    return locator.evaluate((element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        return { left, top, width, height };
    });
}

/** Drags a resize handle by whole pixels, which the window follows one for one. */
async function dragHandle(page: Page, axis: 'width' | 'height', delta: number): Promise<void> {
    if (delta === 0) {
        return;
    }
    const handle = fermenter(page).getByLabel(`Resize Fermenter ${axis}`, { exact: true });
    const handleBox = await box(handle);
    const x = Math.round(handleBox.left + handleBox.width / 2);
    const y = Math.round(handleBox.top + handleBox.height / 2);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(axis === 'width' ? x + delta : x, axis === 'height' ? y + delta : y, { steps: 4 });
    await page.mouse.up();
}

async function openAt(page: Page, width: number, height: number): Promise<void> {
    await dragHandle(page, 'height', height - (await box(fermenter(page))).height);
    await dragHandle(page, 'width', width - (await box(fermenter(page))).width);
    await expect
        .poll(async () => {
            const size = await box(fermenter(page));
            return [size.width, size.height];
        })
        .toEqual([width, height]);
    await page.evaluate(async () => {
        await document.fonts.ready;
    });
}

/** Opens Fermenter and gives Brightness a second target, so that the Level knob has an arc from 30% to 100%. */
async function openWithLevelArc(page: Page, theme: Theme = 'dark'): Promise<void> {
    await page.setViewportSize({ width: 1440, height: 900 });
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
    });
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Fermenter' });
    await fermenter(page).getByRole('button', { name: 'Add target', exact: true }).click();
    await fermenter(page).getByRole('combobox', { name: 'Target 2', exact: true }).selectOption('oscLevel');
    await expect(arcOf(knob(page, 'Level'))).toHaveCount(1);
}

/** The colour a CSS value paints, as red, green and blue. */
async function paintOf(page: Page, value: string): Promise<number[]> {
    return page.evaluate((css) => {
        const probe = document.createElement('div');
        probe.style.color = css;
        document.body.append(probe);
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Expected a canvas to read the colour with');
        }
        context.fillStyle = getComputedStyle(probe).color;
        probe.remove();
        context.fillRect(0, 0, 1, 1);
        return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    }, value);
}

/**
 * The colour on screen at a distance from a knob's centre, at a fraction of its 270 degree sweep. A fraction
 * outside 0 to 1 is in the gap under the dial.
 */
async function colourAt(page: Page, slider: Locator, fraction: number, radius: number): Promise<number[]> {
    const dial = await box(arcOf(slider).locator('..'));
    const angle = ((225 + fraction * 270) * Math.PI) / 180;
    const x = dial.left + dial.width / 2 + radius * Math.sin(angle);
    const y = dial.top + dial.height / 2 - radius * Math.cos(angle);
    const shot = await page.screenshot({ clip: { x: x - 0.5, y: y - 0.5, width: 1, height: 1 } });

    return page.evaluate(async (data) => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d');
        if (!context) {
            throw new Error('Expected a canvas to read the screenshot with');
        }
        context.drawImage(image, 0, 0);
        return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    }, shot.toString('base64'));
}

function distance(one: readonly number[], other: readonly number[]): number {
    return one.reduce((sum, channel, index) => sum + Math.abs(channel - (other[index] ?? 0)), 0);
}

/** The ancestors that would cut off part of an arc, named by their class. */
async function cuttingAncestors(arc: Locator): Promise<string[]> {
    return arc.evaluate((element) => {
        const own = element.getBoundingClientRect();
        const cutting: string[] = [];
        for (let node = element.parentElement; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            const bounds = node.getBoundingClientRect();
            const cutsAcross = style.overflowX !== 'visible' && (own.left < bounds.left || own.right > bounds.right);
            const cutsDown = style.overflowY !== 'visible' && (own.top < bounds.top || own.bottom > bounds.bottom);
            if (cutsAcross || cutsDown) {
                cutting.push(node.className);
            }
        }
        return cutting;
    });
}

/** The printed words and other dials that the arc's outer edge runs into, anywhere on its sweep. */
async function arcCollisions(arc: Locator): Promise<string[]> {
    return arc.evaluate((element) => {
        const dial = element.parentElement;
        const dialog = element.closest('[role="dialog"]');
        if (!dial || !dialog) {
            throw new Error('Expected the arc to stand on a dial in a window');
        }
        const bounds = element.getBoundingClientRect();
        const centreX = bounds.left + bounds.width / 2;
        const centreY = bounds.top + bounds.height / 2;
        const points = Array.from({ length: 55 }, (_, step) => {
            const angle = ((225 + step * 5) * Math.PI) / 180;
            return [
                centreX + (bounds.width / 2) * Math.sin(angle),
                centreY - (bounds.height / 2) * Math.cos(angle),
            ] as const;
        });
        const others = Array.from(dialog.querySelectorAll('span, button, [role="slider"] > div.rounded-full'));

        return others
            .filter((other) => other !== dial && !dial.contains(other) && !other.contains(dial))
            .filter((other) => {
                const rect = other.getBoundingClientRect();
                return points.some(([x, y]) => x > rect.left && x < rect.right && y > rect.top && y < rect.bottom);
            })
            .map((other) => other.textContent || other.className);
    });
}

test.describe('Fermenter macro arcs', () => {
    test.use({ deviceScaleFactor: 2 });
    test.beforeEach(() => {
        test.setTimeout(120000);
    });

    for (const theme of THEMES) {
        test(`paints a 2px arc 5px outside the dial in the ${theme} theme`, async ({ page }) => {
            await openWithLevelArc(page, theme);
            await openAt(page, 1200, 656);
            await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
            const level = knob(page, 'Level');
            const dial = await box(arcOf(level).locator('..'));
            const arc = await box(arcOf(level));
            const dialRadius = dial.width / 2;
            const outer = dialRadius + ARC_OFFSET;
            const lavender = await paintOf(page, 'var(--color-accent-lavender)');

            expect(arc.width).toBe(dial.width + 2 * ARC_OFFSET);
            expect(arc.height).toBe(dial.height + 2 * ARC_OFFSET);

            // The middle of the lit span, in the middle of the ring.
            const lit = await colourAt(page, level, 0.65, outer - ARC_THICKNESS / 2);
            expect(distance(lit, lavender)).toBeLessThan(30);
            // Just inside and just outside the ring, and on the ring before the span starts.
            for (const [fraction, radius] of [
                [0.65, outer - ARC_THICKNESS - 1],
                [0.65, outer + 1],
                [0.15, outer - ARC_THICKNESS / 2],
            ] as const) {
                expect(distance(await colourAt(page, level, fraction, radius), lavender)).toBeGreaterThan(60);
            }
        });
    }

    for (const width of [1200, 320]) {
        test(`is cut by no parent and runs into nothing in a window ${width} wide`, async ({ page }) => {
            await openWithLevelArc(page);
            await openAt(page, width, 656);
            const arc = arcOf(knob(page, 'Level'));
            await arc.scrollIntoViewIfNeeded();

            expect(await cuttingAncestors(arc)).toEqual([]);
            expect(await arcCollisions(arc)).toEqual([]);

            // Brightness moves the cutoff too, on a larger knob whose name stands directly under the dial.
            await fermenter(page).getByRole('tab', { name: 'Filter', exact: true }).click();
            const cutoff = fermenter(page).locator('[data-knob-reach]').first();
            await cutoff.scrollIntoViewIfNeeded();

            expect(await cuttingAncestors(cutoff)).toEqual([]);
            expect(await arcCollisions(cutoff)).toEqual([]);
        });

        test(`draws Texture's arc whole on the warp Amount knob in a window ${width} wide`, async ({ page }) => {
            await openWithLevelArc(page);
            await openAt(page, width, 656);
            await fermenter(page).getByRole('button', { name: 'Texture', exact: true }).click();
            const amount = knob(page, 'Warp amount');
            const arc = arcOf(amount);
            await arc.scrollIntoViewIfNeeded();

            const dial = await box(arc.locator('..'));
            const own = await box(arc);
            expect([own.width, own.height]).toEqual([dial.width + 2 * ARC_OFFSET, dial.height + 2 * ARC_OFFSET]);
            expect(await cuttingAncestors(arc)).toEqual([]);
            expect(await arcCollisions(arc)).toEqual([]);
        });
    }

    test('leaves the knob’s layout and hit area as they were', async ({ page }) => {
        await openWithLevelArc(page);
        await openAt(page, 1200, 656);
        const level = knob(page, 'Level');
        const withArc = await box(level);
        const arc = await box(arcOf(level));
        // A point on the ring, straight above the dial, belongs to what is behind the knob.
        const onRing = await page.evaluate(
            ([x, y]) => document.elementFromPoint(x ?? 0, y ?? 0)?.closest('[data-knob-reach]') !== null,
            [arc.left + arc.width / 2, arc.top + 1]
        );

        await fermenter(page).getByRole('button', { name: 'Motion', exact: true }).click();
        await expect(arcOf(level)).toHaveCount(0);

        // The knob may move with the column beside it, which lists another macro now; its size may not change.
        const without = await box(level);
        expect([without.width, without.height]).toEqual([withArc.width, withArc.height]);
        expect(onRing).toBe(false);
    });

    test('is painted under forced colours only if the value ring is', async ({ page }) => {
        await openWithLevelArc(page);
        await openAt(page, 1200, 656);
        const level = knob(page, 'Level');

        await page.emulateMedia({ forcedColors: 'active' });

        const dialRadius = (await box(arcOf(level).locator('..'))).width / 2;
        const ground = await paintOf(page, 'Canvas');
        const onArc = await colourAt(page, level, 0.65, dialRadius + ARC_OFFSET - ARC_THICKNESS / 2);
        // Level rests at 80%, so its ring is lit here, in the 3px its cap leaves uncovered.
        const onRing = await colourAt(page, level, 0.4, dialRadius - 1.5);

        expect(distance(onArc, ground) < 30).toBe(distance(onRing, ground) < 30);
    });
});
