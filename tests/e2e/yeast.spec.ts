import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

/**
 * Yeast (MIDI FX rack) is not in the inspector's "Add device" menu — it's a
 * premium card surfaced under Browser panel -> Effects -> MIDI FX, and
 * requires a selected track (it attaches to whichever track is selected).
 * Opens the panel and returns once its close control is visible.
 */
async function open_yeast_panel(page: import('@playwright/test').Page): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
    await page.getByRole('option', { name: 'Add MIDI Track' }).click();

    const browser = page.getByRole('complementary', { name: 'Browser panel' });
    await browser.getByRole('tab', { name: 'Effects', exact: true }).click();
    await browser.getByRole('button', { name: 'MIDI Effects' }).click();

    const yeastCard = browser.getByRole('button', { name: 'Yeast' });
    await yeastCard.waitFor({ state: 'visible' });
    await yeastCard.click();

    await expect(page.getByRole('button', { name: 'Close Yeast' })).toBeVisible();
}

test.describe('Yeast (MIDI FX rack panel)', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('opens Phrase with the rack frame and an empty processor rack', async ({ page }) => {
        await open_yeast_panel(page);
        const panel = page.getByRole('region', { name: 'Yeast rack panel' });
        const arpToggle = panel.getByRole('button', { name: 'Arp Off' });
        await expect(panel.getByRole('button', { name: 'Phrase', exact: true })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        await expect(arpToggle).toHaveAttribute('aria-pressed', 'false');

        await panel.getByRole('button', { name: 'Rack', exact: true }).click();
        await expect(panel.getByRole('region', { name: 'Rack chain' }).getByText('No processors yet.')).toBeVisible();
        await expect(arpToggle).toBeVisible();
    });

    test('adding the arpeggiator from Rack updates the chain and arpeggiator toggle', async ({ page }) => {
        await open_yeast_panel(page);
        const panel = page.getByRole('region', { name: 'Yeast rack panel' });
        await panel.getByRole('button', { name: 'Rack', exact: true }).click();

        const chain = panel.getByRole('region', { name: 'Rack chain' });
        await expect(chain.getByText('No processors yet.')).toBeVisible();
        await panel.getByRole('button', { name: '+ Arpeggiator', exact: true }).click();

        await expect(chain.getByRole('button', { name: 'Inspect Arpeggiator' })).toBeVisible();
        await expect(chain.getByRole('button', { name: 'Arpeggiator enabled' })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        await expect(panel.getByRole('button', { name: 'Arp On' })).toHaveAttribute('aria-pressed', 'true');
    });
});
