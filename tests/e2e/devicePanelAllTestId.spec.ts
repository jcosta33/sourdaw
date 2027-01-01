import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function addMidiTrack(page: Page): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
    await page.getByRole('option', { name: 'Add MIDI Track' }).click();
}

async function addDeviceAndOpenPanel(page: Page, device: string): Promise<void> {
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByRole('button', { name: 'Add device' }).click();
    await page.getByRole('menuitem', { name: new RegExp(`^${device}$`) }).click();
    await expect(inspector.getByRole('button', { name: new RegExp(`^Bypass ${device}$`, 'i') })).toBeVisible();
    await inspector.getByText(device, { exact: true }).first().click();
    await expect(page.getByRole('button', { name: `Close ${device}` })).toBeVisible();
}

async function closePanel(page: Page, device: string): Promise<void> {
    const closePanelButton = page.getByRole('button', { name: `Close ${device}` });
    await closePanelButton.click();
    await expect(closePanelButton).toHaveCount(0);
}

test.describe('All device panels — open, verify, close', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await addMidiTrack(page);
    });

    test('Gluten compressor panel opens and closes', async ({ page }) => {
        await addDeviceAndOpenPanel(page, 'Gluten');
        await expect(page.getByRole('slider', { name: 'Threshold' })).toBeVisible();
        await closePanel(page, 'Gluten');
    });

    test('Bacteria FX panel opens and closes', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await addDeviceAndOpenPanel(page, 'Bacteria');
        await expect(page.getByRole('button', { name: 'Presets', exact: true })).toBeVisible();
        const dialog = page.getByRole('dialog', { name: 'Bacteria', exact: true });
        const controls = page.getByRole('region', { name: 'Bacteria controls' });
        const gainBoxes = await Promise.all(
            ['Input', 'Output', 'Mix'].map((name) => controls.getByRole('slider', { name, exact: true }).boundingBox())
        );
        const gainFace = await controls.boundingBox();
        const [input, , mix] = gainBoxes;
        if (!input || !mix || !gainFace) {
            throw new Error('Gain controls or face have no bounding box');
        }
        expect(mix.x - input.x).toBeGreaterThan(gainFace.width / 2);
        const motion = dialog.getByRole('tab', { name: 'Motion', exact: true });
        await motion.click();
        await expect(motion).toHaveAttribute('aria-selected', 'true');
        const snapshots = page.getByRole('group', { name: 'Morph snapshots' });
        const captures = ['A', 'B', 'C', 'D'].map((id) =>
            snapshots.getByRole('button', { name: `Capture snapshot ${id}` })
        );
        const scrollOffsets = () =>
            controls.evaluate((element) => {
                const offsets = [];
                for (let current: Element | null = element; current; current = current.parentElement) {
                    offsets.push({ left: current.scrollLeft, top: current.scrollTop });
                }
                offsets.push({ left: window.scrollX, top: window.scrollY });
                return offsets;
            });
        const initialScroll = await scrollOffsets();
        expect(initialScroll[0]).toEqual({ left: 0, top: 0 });
        await motion.focus();
        expect(await scrollOffsets()).toEqual(initialScroll);
        const firstCapture = captures[0];
        for (let step = 0; step < 50; step++) {
            if (await firstCapture.evaluate((button) => document.activeElement === button)) {
                break;
            }
            await page.keyboard.press('Tab');
            expect(await scrollOffsets()).toEqual(initialScroll);
        }
        const boxes = [];
        for (const [index, capture] of captures.entries()) {
            if (index > 0) {
                await page.keyboard.press('Tab');
            }
            await expect(capture).toBeFocused();
            expect(await scrollOffsets()).toEqual(initialScroll);
            expect(await capture.evaluate((button) => button.matches(':focus-visible'))).toBe(true);
            await expect(capture).toHaveCount(1);
            const box = await capture.boundingBox();
            if (!box) {
                throw new Error('Capture button has no bounding box');
            }
            boxes.push(box);
            const inset = await capture.evaluate((button) => {
                const rect = button.getBoundingClientRect();
                if (!button.parentElement) {
                    throw new Error('Capture button has no card');
                }
                const card = button.parentElement.getBoundingClientRect();
                return Math.min(rect.left - card.left, card.right - rect.right);
            });
            expect(inset).toBeGreaterThanOrEqual(1.5);
            const fits = await capture.evaluate((button) => {
                const card = button.parentElement;
                if (!card) {
                    throw new Error('Capture button has no card');
                }
                const contains = (
                    rect: { left: number; right: number; top: number; bottom: number },
                    first: HTMLElement | null
                ) => {
                    if (rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight) {
                        return false;
                    }
                    for (let ancestor = first; ancestor; ancestor = ancestor.parentElement) {
                        const style = getComputedStyle(ancestor);
                        const bounds = ancestor.getBoundingClientRect();
                        const left = bounds.left + ancestor.clientLeft;
                        const top = bounds.top + ancestor.clientTop;
                        if (
                            style.overflowX !== 'visible' &&
                            (rect.left < left || rect.right > left + ancestor.clientWidth)
                        ) {
                            return false;
                        }
                        if (
                            style.overflowY !== 'visible' &&
                            (rect.top < top || rect.bottom > top + ancestor.clientHeight)
                        ) {
                            return false;
                        }
                    }
                    return true;
                };
                const style = getComputedStyle(button);
                const width = parseFloat(style.outlineWidth);
                const extent = width + parseFloat(style.outlineOffset);
                const rect = button.getBoundingClientRect();
                return (
                    style.outlineStyle !== 'none' &&
                    width > 0 &&
                    contains(card.getBoundingClientRect(), card.parentElement) &&
                    contains(
                        {
                            left: rect.left - extent,
                            right: rect.right + extent,
                            top: rect.top - extent,
                            bottom: rect.bottom + extent,
                        },
                        card
                    )
                );
            });
            expect(fits).toBe(true);
            const face = await controls.boundingBox();
            if (!face) {
                throw new Error('Bacteria controls have no bounding box');
            }
            expect(box.y + box.height).toBeLessThanOrEqual(face.y + face.height + 0.5);
            expect(box.y).toBeGreaterThanOrEqual(face.y - 0.5);
        }
        expect(Math.max(...boxes.map((box) => box.y)) - Math.min(...boxes.map((box) => box.y))).toBeLessThan(1);
        const macroBoxes = await Promise.all(
            Array.from({ length: 8 }, (_, i) => controls.getByRole('slider', { name: `Macro ${i + 1}` }).boundingBox())
        );
        const rows = new Map<number, number>();
        for (const box of macroBoxes) {
            if (!box) {
                throw new Error('Macro control has no bounding box');
            }
            const y = Math.round(box.y);
            rows.set(y, (rows.get(y) ?? 0) + 1);
        }
        expect(new Set(rows.values()).size).toBe(1);
        await dialog.getByLabel('Resize Bacteria width', { exact: true }).press('Home');
        const heightHandle = dialog.getByLabel('Resize Bacteria height', { exact: true });
        for (let step = 0; step < 100; step++) {
            const height = await dialog.evaluate((element) => Math.round(element.getBoundingClientRect().height));
            if (height <= 160) {
                break;
            }
            await heightHandle.press('ArrowUp');
        }
        await expect
            .poll(() => dialog.evaluate((element) => Math.round(element.getBoundingClientRect().width)))
            .toBe(320);
        await expect
            .poll(() => dialog.evaluate((element) => Math.round(element.getBoundingClientRect().height)))
            .toBe(160);
        await expect.poll(() => controls.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
        const captureD = snapshots.getByRole('button', { name: 'Capture snapshot D' });
        await captureD.scrollIntoViewIfNeeded();
        await captureD.focus();
        await expect(captureD).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(captureD).toHaveAttribute(
            'aria-description',
            'Populated; capturing overwrites the stored snapshot'
        );
        // The tabs wrap inside the short title row here, and all of them stay in sight.
        const actions = dialog.getByTestId('floating-device-panel-actions-scroller');
        const actionsBox = await actions.boundingBox();
        if (!actionsBox) {
            throw new Error('Actions scroller has no bounding box');
        }
        // The boxes below say something only of a wrapped row.
        const bypassBox = await actions.getByRole('button', { name: 'Bypass', exact: true }).boundingBox();
        const firstTabBox = await dialog.getByRole('tab', { name: 'Signal', exact: true }).boundingBox();
        if (!bypassBox || !firstTabBox) {
            throw new Error('The Bypass key or the Signal tab has no bounding box');
        }
        expect(firstTabBox.y).toBeGreaterThanOrEqual(bypassBox.y + bypassBox.height);
        for (const name of ['Signal', 'Motion', 'Shapes']) {
            const tab = dialog.getByRole('tab', { name, exact: true });
            const tabBox = await tab.boundingBox();
            if (!tabBox) {
                throw new Error(`The ${name} tab has no bounding box`);
            }
            expect(tabBox.x, name).toBeGreaterThanOrEqual(actionsBox.x - 0.5);
            expect(tabBox.x + tabBox.width, name).toBeLessThanOrEqual(actionsBox.x + actionsBox.width + 0.5);
            expect(tabBox.y, name).toBeGreaterThanOrEqual(actionsBox.y - 0.5);
            expect(tabBox.y + tabBox.height, name).toBeLessThanOrEqual(actionsBox.y + actionsBox.height + 0.5);
            const hit = await tab.evaluate((element) => {
                const rect = element.getBoundingClientRect();
                const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
                return element.contains(target);
            });
            expect(hit, name).toBe(true);
        }
        // A pointer reaches them.
        const shapes = dialog.getByRole('tab', { name: 'Shapes', exact: true });
        await shapes.click();
        await expect(shapes).toHaveAttribute('aria-selected', 'true');
        await motion.click();
        await expect(motion).toHaveAttribute('aria-selected', 'true');
        // And so does the keyboard.
        await motion.focus();
        await page.keyboard.press('ArrowLeft');
        const signal = dialog.getByRole('tab', { name: 'Signal', exact: true });
        await expect(signal).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(signal).toHaveAttribute('aria-selected', 'true');
        await expect.poll(() => controls.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
        await closePanel(page, 'Bacteria');
    });

    test('Dutch Oven reverb panel opens', async ({ page }) => {
        await addDeviceAndOpenPanel(page, 'Dutch Oven');
        await expect(page.getByRole('slider', { name: 'Decay', exact: true })).toBeVisible();
        await closePanel(page, 'Dutch Oven');
    });

    test('Crust limiter panel opens', async ({ page }) => {
        await addDeviceAndOpenPanel(page, 'Crust');
        await expect(page.getByRole('button', { name: 'True peak', exact: true })).toBeVisible();
        await closePanel(page, 'Crust');
    });

    test('Grinder amp panel opens', async ({ page }) => {
        await addDeviceAndOpenPanel(page, 'Grinder');
        await expect(page.getByLabel('Search Grinder presets')).toBeVisible();
        await closePanel(page, 'Grinder');
    });
});
