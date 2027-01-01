import { type Locator, type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

/**
 * Opens the Scoring (Tuner) device panel on a fresh Audio track and returns
 * once the panel's close control is visible.
 */
async function open_scoring_panel(page: Page): Promise<void> {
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

async function isFullyReachableIn(locator: Locator, containerSelector: string): Promise<boolean> {
    return locator.evaluate((element, selector) => {
        const container = element.closest(selector);
        if (container === null) {
            return false;
        }
        const bounds = container.getBoundingClientRect();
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
        for (let parent = element.parentElement; parent && parent !== container; parent = parent.parentElement) {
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
    }, containerSelector);
}

test.describe('Tuner (Scoring device panel)', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Adding a Scoring device opens the tuner panel with default reference and needle mode', async ({ page }) => {
        await open_scoring_panel(page);

        // Default display mode is 'needle' — its tab is selected, the
        // others are not, and the needle canvas (not strobe/poly) is rendered.
        const needleTab = page.getByRole('tab', { name: 'Needle' });
        const strobeTab = page.getByRole('tab', { name: 'Strobe' });
        const polyTab = page.getByRole('tab', { name: 'Poly' });
        await expect(needleTab).toHaveAttribute('aria-selected', 'true');
        await expect(strobeTab).toHaveAttribute('aria-selected', 'false');
        await expect(polyTab).toHaveAttribute('aria-selected', 'false');
        await expect(page.getByRole('img', { name: 'Needle tuner display' })).toBeVisible();

        // Default A4 reference is 440 Hz, reflected on the reference knob.
        const referenceKnob = page.getByRole('slider', { name: 'Concert A reference' });
        await expect(referenceKnob).toHaveAttribute('aria-valuenow', '440');
    });

    test('Switching display mode updates the selected tab and the rendered display', async ({ page }) => {
        await open_scoring_panel(page);

        const needleTab = page.getByRole('tab', { name: 'Needle' });
        const strobeTab = page.getByRole('tab', { name: 'Strobe' });

        await strobeTab.click();

        await expect(strobeTab).toHaveAttribute('aria-selected', 'true');
        await expect(needleTab).toHaveAttribute('aria-selected', 'false');
        await expect(page.getByRole('img', { name: 'Strobe tuner display' })).toBeVisible();
        await expect(page.getByRole('img', { name: 'Needle tuner display' })).not.toBeVisible();

        const polyTab = page.getByRole('tab', { name: 'Poly' });
        await polyTab.click();

        await expect(polyTab).toHaveAttribute('aria-selected', 'true');
        await expect(strobeTab).toHaveAttribute('aria-selected', 'false');
        await expect(page.getByRole('img', { name: 'Strobe tuner display' })).not.toBeVisible();
        await expect(page.getByTestId('tuner-poly-display')).toBeVisible();
    });

    test('Keeps the tuner readout and controls reachable at the floating editor floor', async ({ page }) => {
        await page.locator('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record or import' }).click();
        const browser = page.getByRole('complementary', { name: 'Browser panel' });
        await browser.getByRole('tab', { name: 'Effects' }).click();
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

        const modeTabs = ['Needle', 'Strobe', 'Poly'].map((mode) => editor.getByRole('tab', { name: mode }));
        for (const tab of modeTabs) {
            await expect(tab).toBeVisible();
        }
        const tabsReachable = () => Promise.all(modeTabs.map((tab) => isFullyReachableIn(tab, '[role="dialog"]')));
        await expect.poll(tabsReachable).toEqual([true, true, true]);

        const panel = editor.getByRole('tabpanel');
        const reference = panel.getByRole('slider', { name: 'Concert A reference' });
        const importScale = panel.getByRole('button', { name: 'Import scale' });
        const needleDisplay = panel.getByRole('img', { name: 'Needle tuner display' });
        await expect(reference).toBeAttached();
        await expect(importScale).toBeAttached();
        await expect(needleDisplay).toBeAttached();

        await reference.focus();
        await expect(reference).toBeFocused();
        await expect.poll(() => isFullyReachableIn(reference, '[data-testid="floating-device-panel-body"]')).toBe(true);

        await page.keyboard.press('Tab');
        await expect(importScale).toBeFocused();
        await expect
            .poll(() => isFullyReachableIn(importScale, '[data-testid="floating-device-panel-body"]'))
            .toBe(true);

        await needleDisplay.scrollIntoViewIfNeeded();
        await expect(needleDisplay).toBeVisible();
        await expect.poll(tabsReachable).toEqual([true, true, true]);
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
