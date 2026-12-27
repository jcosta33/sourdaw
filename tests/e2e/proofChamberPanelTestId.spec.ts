import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

/**
 * Dutch Oven is the ProofChamber algorithmic reverb (`dutch-oven`). Adding it
 * via the inspector's "Add device" menu creates a real device card whose panel
 * (`ProofChamberPanel`) mounts always-rendered Core knobs — Size, Decay, Mix,
 * Pre — each a `role="slider"` with `aria-label={label}` and `aria-valuenow`.
 *
 * The existing `devicePanelAllTestId.spec.ts:84` only checks the card exists;
 * this spec asserts a state change: the bypass count rises by one, and a Core
 * knob's `aria-valuenow` moves on ArrowUp.
 */
test.describe('ProofChamber (Dutch Oven) panel — add device and drive a knob', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');
    });

    test('Adding Dutch Oven creates a bypassable device card whose panel knob responds to ArrowUp', async ({
        page,
    }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await inspector.getByRole('button', { name: 'Add device' }).click();

        const devices_before = await inspector.getByRole('button', { name: /^Bypass /i }).count();
        await page.getByRole('menuitem', { name: /^Dutch Oven$/ }).click();

        // The add mounts a Dutch Oven device card: the Bypass-button count
        // rises by one and a `Bypass Dutch Oven` toggle appears — the same
        // contract the rewritten Crust test asserts.
        await expect(inspector.getByRole('button', { name: /^Bypass Dutch Oven$/i })).toBeVisible();
        const devices_after = await inspector.getByRole('button', { name: /^Bypass /i }).count();
        expect(devices_after).toBe(devices_before + 1);

        // Open the ProofChamber panel by clicking the device card. Dutch Oven
        // declares `hasCustomUI`, so the card routes through
        // `showDevicePanelForType` and mounts `ProofChamberPanel`. The always-
        // rendered Core "Size" knob is the panel-mounted signal.
        await inspector.getByText('Dutch Oven', { exact: false }).first().click();
        const sizeKnob = page.getByRole('slider', { name: 'Size' }).first();
        await expect(sizeKnob).toBeVisible({ timeout: 10_000 });
        const panel = page.getByRole('region', { name: 'Dutch Oven controls' });
        const width = panel.getByRole('slider', { name: 'Width' });
        await expect(panel.getByRole('group', { name: 'Reverb algorithm' })).toBeVisible();
        await expect(width).toBeVisible();
        const sections = panel.getByRole('navigation', { name: 'Dutch Oven sections' });
        const motion = sections.getByRole('button', { name: 'Motion' });
        await motion.press('Space');
        await expect(motion).toHaveAttribute('aria-pressed', 'true');
        await expect(
            panel.getByRole('region', { name: 'Motion controls' }).getByRole('slider', { name: 'Rate' })
        ).toBeVisible();
        await expect(width).toBeVisible();
        await expect(sizeKnob).toBeVisible();

        // Focus the knob, press ArrowUp, and assert aria-valuenow increases —
        // the same state-change pattern as deviceKnobKeyboardTestId.spec.ts:31.
        await sizeKnob.focus();
        const before = Number(await sizeKnob.getAttribute('aria-valuenow'));
        await page.keyboard.press('ArrowUp');
        await expect.poll(async () => Number(await sizeKnob.getAttribute('aria-valuenow'))).toBeGreaterThan(before);
    });
    test('keeps the tail alongside controls and reachable at minimum size', async ({ page }) => {
        await page.setViewportSize({ width: 1680, height: 1020 });
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await inspector.getByRole('button', { name: 'Add device' }).click();
        await page.getByRole('menuitem', { name: /^Dutch Oven$/ }).click();
        await inspector.getByText('Dutch Oven', { exact: false }).first().click();
        const panel = page.getByRole('region', { name: 'Dutch Oven controls' });
        const algorithm = panel.getByRole('group', { name: 'Reverb algorithm' });
        const presets = panel.getByRole('group', { name: 'Space presets' });
        await expect(algorithm.getByRole('button', { name: 'Plate', exact: true })).toBeVisible();
        await expect(presets.getByRole('button', { name: /^Plate / })).toBeVisible();
        await expect(panel.getByText('Algorithm', { exact: true })).toBeVisible();
        await expect(panel.getByText('Load space preset', { exact: true })).toBeVisible();
        await expect(panel.getByText('12.0 kHz', { exact: true })).toHaveCount(2);
        await expect(panel.getByText('80 Hz', { exact: true })).toHaveCount(2);
        const core = panel.getByRole('slider', { name: 'Size' });
        const tail = panel.getByRole('region', { name: 'Tail view' }).locator('canvas').first();
        const coreBox = await core.boundingBox();
        const toneBox = await panel.getByRole('slider', { name: 'Hi Cut' }).boundingBox();
        const tailBox = await tail.boundingBox();
        const panelBox = await panel.boundingBox();
        if (!coreBox || !tailBox || !toneBox || !panelBox) {
            throw new Error('Core, Tone, Tail, or panel has no layout box');
        }
        expect(tailBox.x).toBeGreaterThan(coreBox.x + coreBox.width);
        expect(tailBox.x).toBeGreaterThan(toneBox.x + toneBox.width);
        expect(tailBox.x).toBeGreaterThanOrEqual(panelBox.x);
        expect(tailBox.y).toBeGreaterThanOrEqual(panelBox.y);
        expect(tailBox.x + tailBox.width).toBeLessThanOrEqual(panelBox.x + panelBox.width);
        expect(tailBox.y + tailBox.height).toBeLessThanOrEqual(panelBox.y + panelBox.height);
        expect(tailBox.y).toBeLessThan(coreBox.y + coreBox.height);
        expect(tailBox.y + tailBox.height).toBeGreaterThan(coreBox.y);
        expect(tailBox.y).toBeLessThan(toneBox.y + toneBox.height);
        expect(tailBox.y + tailBox.height).toBeGreaterThan(toneBox.y);
        for (const name of ['Resize Dutch Oven width', 'Resize Dutch Oven height']) {
            const separator = page.getByRole('separator', { name });
            await separator.focus();
            await page.keyboard.press('Home');
            await expect(separator).toHaveAttribute('aria-valuenow', name.endsWith('width') ? '320' : '160');
        }
        await expect.poll(() => panel.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
        await panel.focus();
        const tailIntersection = () =>
            tail.evaluate((element) => {
                const canvas = element.getBoundingClientRect();
                const viewport = element.closest('[aria-label="Dutch Oven controls"]')?.getBoundingClientRect();
                if (!viewport) {
                    return 0;
                }
                return Math.max(0, Math.min(canvas.bottom, viewport.bottom) - Math.max(canvas.top, viewport.top));
            });
        for (let attempt = 0; attempt < 12 && (await tailIntersection()) === 0; attempt += 1) {
            const before = await panel.evaluate((element) => element.scrollTop);
            await page.keyboard.press('PageDown');
            await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBeGreaterThan(before);
        }
        expect(await tailIntersection()).toBeGreaterThan(0);
    });
});
