import { expect, test } from './e2eTest';
import { LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS, PREFERENCES_STORAGE_KEY } from './e2eUtils';

import type { Locator, Page } from '@playwright/test';

async function openMixer(page: Page, width: number, height: number, uiScale: number) {
    await page.setViewportSize({ width, height });
    await page.addInitScript(
        ({ preferencesKey, uiScale }) => {
            if (window !== window.top) {
                return;
            }
            window.localStorage.setItem(preferencesKey, JSON.stringify({ json: { uiScale } }));
            window.localStorage.setItem('wd:onboarding-completed', '1');
            window.localStorage.setItem('sourdaw-alpha-notice-dismissed', '{"json":true}');
            window.localStorage.setItem('wd:first-load-hint-shown', '1');
        },
        { preferencesKey: PREFERENCES_STORAGE_KEY, uiScale }
    );
    await page.goto('/');
    const app = page.frameLocator('iframe[title="Sourdaw"]');
    const launch = app.getByLabel('Sourdaw — start a project');
    await expect(launch).toBeVisible({ timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS });
    await app.locator('#launch-new-project').click();
    await expect(launch).toHaveCount(0, { timeout: 30_000 });
    const addAudio = app.getByRole('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record' });
    await addAudio.click();
    await expect(addAudio).toBeHidden();
    await app.getByRole('button', { name: 'Toggle bottom dock', exact: true }).click();
    await expect(app.getByRole('region', { name: 'Mixer panel' })).toBeVisible();
    const separator = app.getByRole('separator', { name: 'Resize mixer panel', exact: true });
    await expect(separator).toBeVisible();
    await expect.poll(() => separator.evaluate(() => window.innerHeight)).toBe(height / uiScale);
    return separator;
}

async function readSplit(separator: Locator) {
    return separator.evaluate((element) => {
        const arrangement = element.previousElementSibling;
        const dock = element.nextElementSibling;
        const column = element.parentElement;
        if (!arrangement || !dock || !column) {
            throw new Error('Mixer separator is missing its split panes');
        }
        const arrangementFloor = Number.parseFloat(getComputedStyle(arrangement).minHeight);
        return {
            dock: dock.getBoundingClientRect().height,
            arrangement: arrangement.getBoundingClientRect().height,
            arrangementFloor,
            available:
                column.getBoundingClientRect().height - element.getBoundingClientRect().height - arrangementFloor,
            now: element.getAttribute('aria-valuenow'),
        };
    });
}

async function expectDock(separator: Locator, height: number) {
    await expect
        .poll(async () => {
            const split = await readSplit(separator);
            return {
                dock: split.dock,
                now: split.now,
                arrangementMeetsFloor: split.arrangement >= split.arrangementFloor,
            };
        })
        .toEqual({ dock: height, now: String(height), arrangementMeetsFloor: true });
}

async function beginDrag(separator: Locator) {
    const box = await separator.boundingBox();
    if (!box) {
        throw new Error('Mixer separator has no rendered box');
    }
    const origin = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const { mouse } = separator.page();
    await mouse.move(origin.x, origin.y);
    await mouse.down();
    return origin;
}

test('Mixer separator reverses immediately from both bounds in the short scaled window', async ({ page }) => {
    const scale = 1.25;
    const separator = await openMixer(page, 1600, 515, scale);
    const { available } = await readSplit(separator);
    const max = Math.floor(available);
    expect(max).toBeGreaterThan(130);
    expect(max).toBeLessThan(208);
    await expect.poll(async () => (await readSplit(separator)).dock).toBe(max);

    await separator.press('ArrowDown');
    await expect.poll(async () => (await readSplit(separator)).dock).toBe(max - 10);
    await expectDock(separator, max - 10);
    await expect(separator).toHaveAttribute('aria-valuemin', '120');
    await expect(separator).toHaveAttribute('aria-valuemax', String(max));
    await separator.press('Home');
    await expectDock(separator, 120);
    await separator.press('ArrowDown');
    await expectDock(separator, 120);
    await separator.press('End');
    await expectDock(separator, max);

    const { x, y } = await beginDrag(separator);
    try {
        await page.mouse.move(x, y - 40 * scale, { steps: 4 });
        await expectDock(separator, max);
        await page.mouse.move(x, y - 35 * scale);
        await expectDock(separator, max - 5);
        await page.mouse.move(x, y + 40 * scale, { steps: 4 });
        await expectDock(separator, 120);
        await page.mouse.move(x, y + 35 * scale);
        await expectDock(separator, 125);
    } finally {
        await page.mouse.up();
    }
});

test('Mixer separator grows and shrinks with real keyboard and pointer input in a roomy window', async ({ page }) => {
    const separator = await openMixer(page, 1440, 900, 1);
    const { available } = await readSplit(separator);
    expect(available).toBeGreaterThan(337);
    await expectDock(separator, 297);
    await expect(separator).toHaveAttribute('aria-valuemax', String(Math.floor(available)));

    await page.setViewportSize({ width: 1440, height: 412 });
    await expect.poll(() => separator.evaluate(() => window.innerHeight)).toBe(412);
    const constrainedMax = Math.floor((await readSplit(separator)).available);
    expect(constrainedMax).toBeGreaterThanOrEqual(120);
    expect(constrainedMax).toBeLessThan(208);
    await expectDock(separator, constrainedMax);
    await separator.press('ArrowUp');
    await expectDock(separator, constrainedMax);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expectDock(separator, 297);

    await separator.press('ArrowUp');
    await expectDock(separator, 307);
    await separator.press('ArrowDown');
    await expectDock(separator, 297);

    const { x, y } = await beginDrag(separator);
    try {
        await page.mouse.move(x, y - 40, { steps: 4 });
        await expectDock(separator, 337);
        await page.mouse.move(x, y + 20, { steps: 4 });
        await expectDock(separator, 277);
    } finally {
        await page.mouse.up();
    }
});

test('Mixer fader travel and meter height follow the dock height', async ({ page }) => {
    const separator = await openMixer(page, 1440, 900, 1);
    const app = page.frameLocator('iframe[title="Sourdaw"]');
    const grid = app.getByRole('grid', { name: 'Mixer channels', exact: true });
    const faderTrack = grid
        .getByRole('slider', { name: 'Audio 1 gain', exact: true })
        .locator('[data-role="fader-track"]');
    const meter = grid.getByRole('meter', { name: 'Level meter', exact: true }).first();
    const heightOf = (locator: Locator) => locator.evaluate((element) => element.getBoundingClientRect().height);

    await expectDock(separator, 297);
    const defaultFaderHeight = await heightOf(faderTrack);
    const defaultMeterHeight = await heightOf(meter);
    const { available } = await readSplit(separator);
    const maxDock = Math.floor(available);
    expect(maxDock).toBeGreaterThan(297);

    await separator.press('End');
    await expectDock(separator, maxDock);

    const growth = maxDock - 297;
    await expect
        .poll(async () => (await heightOf(faderTrack)) - defaultFaderHeight)
        .toBeGreaterThan(growth * 0.75);
    await expect
        .poll(async () => (await heightOf(meter)) - defaultMeterHeight)
        .toBeGreaterThan(growth * 0.75);
});

test('Mixer preserves both panel floors when the virtual keyboard is open', async ({ page }) => {
    const separator = await openMixer(page, 1440, 900, 1);
    const app = page.frameLocator('iframe[title="Sourdaw"]');
    const keyboard = app.getByTestId('virtual-keyboard-dock');
    const keyboardSeparator = app.getByRole('separator', { name: 'Resize virtual keyboard', exact: true });
    await app.getByRole('button', { name: 'Toggle virtual keyboard' }).click();
    await expect(keyboard).toBeVisible();
    await expectDock(separator, 297);
    const keyboardHeight = await keyboard.evaluate((element) => element.getBoundingClientRect().height);
    expect(keyboardHeight).toBe(128);

    await page.setViewportSize({ width: 1440, height: 545 });
    await expect.poll(() => separator.evaluate(() => window.innerHeight)).toBe(545);
    const { available } = await readSplit(separator);
    const separatorHeight = await keyboardSeparator.evaluate((element) => element.getBoundingClientRect().height);
    const max = Math.floor(available - separatorHeight - keyboardHeight);
    expect(max).toBeGreaterThan(130);
    expect(max).toBeLessThan(208);
    await expectDock(separator, max);
    await expect(separator).toHaveAttribute('aria-valuemax', String(max));
    await separator.press('Home');
    await expectDock(separator, 120);
    await separator.press('End');
    await expectDock(separator, max);
    await separator.press('ArrowDown');
    await expectDock(separator, max - 10);
    await expect(keyboard).toHaveCSS('height', '128px');

    await page.setViewportSize({ width: 1440, height: 412 });
    await expectDock(separator, 120);
    await expect(separator).toHaveAttribute('aria-valuemax', '120');
    await expect(keyboard).toHaveCSS('height', '80px');
    await expect
        .poll(() =>
            separator.evaluate((element) => {
                const column = element.parentElement;
                return column !== null && column.scrollHeight > column.clientHeight;
            })
        )
        .toBe(true);

    await page.setViewportSize({ width: 1440, height: 900 });
    await expectDock(separator, max - 10);
    await expect(keyboard).toHaveCSS('height', '128px');
});
