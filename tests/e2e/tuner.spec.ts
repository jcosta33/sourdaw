import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

import type { Locator } from '@playwright/test';

/**
 * Opens the Scoring (Tuner) device panel on a fresh Audio track and returns
 * once the panel's close control is visible. Mirrors the device-expansion
 * flow proven in devicePanels.spec.ts (Add device -> menuitem -> open panel).
 */
async function open_scoring_panel(page: import('@playwright/test').Page): Promise<void> {
    const addAudioButton = page.locator('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record or import' });
    await addAudioButton.waitFor({ state: 'visible' });
    await addAudioButton.click();

    const addDeviceButton = page.getByLabel('Add device');
    await expect(addDeviceButton).toBeVisible();
    await addDeviceButton.click();

    const scoringItem = page.getByRole('menuitem', { name: /Scoring/i });
    await scoringItem.waitFor({ state: 'visible' });
    await scoringItem.click();

    // The device card lands in the chain before the panel opens.
    const scoringCard = page.getByText('Scoring', { exact: true });
    await scoringCard.dblclick();

    await expect(page.getByRole('button', { name: 'Close Scoring' })).toBeVisible();
}

async function isFullyReachable(locator: Locator): Promise<boolean> {
    return locator.evaluate((element) => {
        const body = element.closest('[data-testid="floating-device-panel-body"]');
        if (body === null) {
            return false;
        }
        const bounds = body.getBoundingClientRect();
        const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
        const hit = document.elementFromPoint(left + width / 2, top + height / 2);
        if (
            width <= 0 ||
            height <= 0 ||
            left < bounds.left ||
            right > bounds.right ||
            top < bounds.top ||
            bottom > bounds.bottom ||
            !element.contains(hit)
        ) {
            return false;
        }
        for (let parent = element.parentElement; parent && parent !== body; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            const clip = parent.getBoundingClientRect();
            if (style.overflowY !== 'visible' && (top < clip.top || bottom > clip.bottom)) {
                return false;
            }
            if (style.overflowX !== 'visible' && (left < clip.left || right > clip.right)) {
                return false;
            }
        }
        return true;
    });
}

test.describe('Tuner (Scoring device panel)', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Adding a Scoring device opens the tuner panel with default reference and needle mode', async ({ page }) => {
        await open_scoring_panel(page);

        // Default display mode is 'needle' — its mode button is pressed, the
        // others are not, and the needle canvas (not strobe/poly) is rendered.
        const needleButton = page.getByRole('button', { name: 'Needle display mode' });
        const strobeButton = page.getByRole('button', { name: 'Strobe display mode' });
        const polyButton = page.getByRole('button', { name: 'Poly display mode' });
        await expect(needleButton).toHaveAttribute('aria-pressed', 'true');
        await expect(strobeButton).toHaveAttribute('aria-pressed', 'false');
        await expect(polyButton).toHaveAttribute('aria-pressed', 'false');
        await expect(page.getByRole('img', { name: 'Needle tuner display' })).toBeVisible();

        // Default A4 reference is 440 Hz, reflected on the reference knob.
        const referenceKnob = page.getByRole('slider', { name: 'Concert A reference' });
        await expect(referenceKnob).toHaveAttribute('aria-valuenow', '440');
    });

    test('Switching display mode updates the pressed button and the rendered display', async ({ page }) => {
        await open_scoring_panel(page);

        const needleButton = page.getByRole('button', { name: 'Needle display mode' });
        const strobeButton = page.getByRole('button', { name: 'Strobe display mode' });

        await strobeButton.click();

        await expect(strobeButton).toHaveAttribute('aria-pressed', 'true');
        await expect(needleButton).toHaveAttribute('aria-pressed', 'false');
        await expect(page.getByRole('img', { name: 'Strobe tuner display' })).toBeVisible();
        await expect(page.getByRole('img', { name: 'Needle tuner display' })).not.toBeVisible();

        const polyButton = page.getByRole('button', { name: 'Poly display mode' });
        await polyButton.click();

        await expect(polyButton).toHaveAttribute('aria-pressed', 'true');
        await expect(strobeButton).toHaveAttribute('aria-pressed', 'false');
        await expect(page.getByRole('img', { name: 'Strobe tuner display' })).not.toBeVisible();
    });

    test('Keeps the tuner readout and controls reachable at the floating editor floor', async ({ page }) => {
        await page.locator('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record or import' }).click();
        const browser = page.getByRole('complementary', { name: 'Browser panel' });
        await browser.getByRole('tab', { name: 'Effects' }).click();
        await browser.getByRole('button', { name: /^Audio FX\b/ }).click();
        await browser.getByRole('button', { name: /^Utility\b/ }).click();
        await browser.getByRole('button', { name: /^Scoring\b/ }).press('Enter');

        const editor = page.getByRole('dialog', { name: 'Scoring', exact: true });
        await editor.getByLabel('Resize Scoring width', { exact: true }).press('Home');
        await editor.getByLabel('Resize Scoring height', { exact: true }).press('Home');
        await expect
            .poll(() =>
                editor.evaluate((element) => {
                    const { width, height } = element.getBoundingClientRect();
                    return [width, height];
                })
            )
            .toEqual([320, 160]);

        const modeButtons = ['Needle', 'Strobe', 'Poly'].map((mode) =>
            editor.getByRole('button', { name: `${mode} display mode` })
        );
        const reference = editor.getByRole('slider', { name: 'Concert A reference' });
        const readout = editor
            .getByText('Waiting for pitch', { exact: true })
            .and(editor.locator(':not([role="status"])'));
        const core = [...modeButtons, reference, readout];
        await expect.poll(() => Promise.all(core.map(isFullyReachable))).toEqual([true, true, true, true, true]);

        const details = editor.getByRole('region', { name: 'Tuner display and settings' });
        await expect(details.getByRole('img', { name: 'Pitch history graph' })).toBeAttached();
        await reference.focus();
        await page.keyboard.press('Tab');
        await expect(details).toBeFocused();

        const scrolling = await details.evaluateHandle((viewport) => {
            const observed = { moved: false, settledAfterFocus: false };
            viewport.addEventListener(
                'scroll',
                () => {
                    observed.moved = true;
                },
                { once: true }
            );
            viewport.addEventListener('scrollend', function onScrollEnd() {
                const focused = viewport.ownerDocument.activeElement;
                if (focused !== viewport && viewport.contains(focused)) {
                    observed.settledAfterFocus = true;
                    viewport.removeEventListener('scrollend', onScrollEnd);
                }
            });
            return observed;
        });
        await page.keyboard.press('PageDown');
        await page.waitForFunction((observed) => observed.moved, scrolling, { timeout: 5000 });

        await page.keyboard.press('Tab');
        const importScale = details.getByRole('button', { name: 'Import Scale (.scl, .tun)' });
        await expect(importScale).toBeFocused();
        // A native page scroll can keep moving after Tab initially reveals the button.
        await expect.poll(() => scrolling.evaluate((observed) => observed.settledAfterFocus)).toBe(true);
        expect(await isFullyReachable(importScale)).toBe(true);
        await expect.poll(() => Promise.all(core.map(isFullyReachable))).toEqual([true, true, true, true, true]);

        await page.keyboard.press('Shift+Tab');
        await expect(details).toBeFocused();
        const beforePageUp = await details.evaluate((viewport) => viewport.scrollTop);
        await page.keyboard.press('PageUp');
        await expect.poll(() => details.evaluate((viewport) => viewport.scrollTop)).toBeLessThan(beforePageUp);
    });

    test('Can adjust the A4 reference pitch via keyboard and the displayed value updates', async ({ page }) => {
        await open_scoring_panel(page);

        const referenceKnob = page.getByRole('slider', { name: 'Concert A reference' });
        await expect(referenceKnob).toHaveAttribute('aria-valuenow', '440');

        await referenceKnob.focus();
        await page.keyboard.press('ArrowUp');

        // The knob is a controlled component driven by the tuner store; the
        // committed value must move off the default and stay a whole Hz value.
        await expect(referenceKnob).not.toHaveAttribute('aria-valuenow', '440');
        const raised = Number(await referenceKnob.getAttribute('aria-valuenow'));
        expect(raised).toBeGreaterThan(440);

        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('ArrowDown');
        const lowered = Number(await referenceKnob.getAttribute('aria-valuenow'));
        expect(lowered).toBeLessThan(raised);
    });
});
