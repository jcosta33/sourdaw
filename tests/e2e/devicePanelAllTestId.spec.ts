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
    // Bacteria's faceplate paints over the chrome and intercepts pointer clicks;
    // the control is still keyboard-operable via its aria-label.
    await closePanelButton.focus();
    await page.keyboard.press('Enter');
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
        await expect(page.getByLabel('Search Bacteria presets')).toBeVisible();
        const dialog = page.getByRole('dialog', { name: 'Bacteria' });
        const controls = page.getByRole('region', { name: 'Bacteria controls' });
        const snapshots = page.getByRole('group', { name: 'Morph snapshots' });
        const captures = ['A', 'B', 'C', 'D'].map((id) =>
            snapshots.getByRole('button', { name: `Capture snapshot ${id}` })
        );
        const boxes = [];
        for (const capture of captures) {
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
            const face = await controls.boundingBox();
            if (!face) {
                throw new Error('Bacteria controls have no bounding box');
            }
            expect(box.y + box.height).toBeLessThanOrEqual(face.y + face.height + 0.5);
            expect(box.y).toBeGreaterThanOrEqual(face.y - 0.5);
        }
        expect(Math.max(...boxes.map((box) => box.y)) - Math.min(...boxes.map((box) => box.y))).toBeLessThan(1);
        const gainBoxes = await Promise.all(
            ['Input', 'Output', 'Mix'].map((name) => controls.getByRole('slider', { name, exact: true }).boundingBox())
        );
        const face = await controls.boundingBox();
        const [input, , mix] = gainBoxes;
        if (!input || !mix || !face) {
            throw new Error('Gain controls or face have no bounding box');
        }
        expect(mix.x - input.x).toBeGreaterThan(face.width / 2);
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
        await closePanel(page, 'Bacteria');
    });

    test('Dutch Oven reverb panel opens', async ({ page }) => {
        await addDeviceAndOpenPanel(page, 'Dutch Oven');
        await expect(page.getByRole('slider', { name: 'Decay' })).toBeVisible();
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
