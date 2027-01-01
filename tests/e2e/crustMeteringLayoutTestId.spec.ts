import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

test.describe('Crust metering layout', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.keyboard.press(`${MOD}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await inspector.getByRole('button', { name: 'Add device' }).click();
        await page.getByRole('menuitem', { name: /^Crust$/ }).click();
        await expect(inspector.getByRole('button', { name: /^Bypass Crust$/i })).toBeVisible();
        await inspector.getByText('Crust', { exact: false }).first().click();
    });

    test('shows one processed peak and keeps the widest readouts inside the screen', async ({ page }) => {
        const controls = page.getByRole('region', { name: 'Crust controls' });
        await expect(controls.getByRole('meter', { name: 'Processed peak' })).toBeVisible();
        await expect(controls.getByRole('meter')).toHaveCount(1);
        const targetButton = page.getByRole('button', { name: /^Loudness target:/ });
        await expect(targetButton).toBeVisible();
        await targetButton.click();
        await page.getByRole('menu').getByRole('menuitemradio').first().click();

        const screen = controls.getByRole('group', { name: /^Output level over the last four seconds/ });
        await expect(screen).toBeVisible();
        const geometry = await screen.evaluate((element) => {
            const widest = ['98.9 dB', '98.9 LU', '18.0 dB', '−98.9 dBTP'];
            const readouts = Array.from(element.querySelectorAll('dl > div'), (row, index) => {
                const label = row.querySelector('dt');
                const value = row.querySelector('dd > span');
                if (!label || !value) {
                    throw new Error('Expected a readout label and value');
                }
                value.textContent = widest[index] ?? '';
                return {
                    labelRight: label.getBoundingClientRect().right,
                    valueLeft: value.getBoundingClientRect().left,
                };
            });
            // Text that is not drawn has an all-zero box, which would read as lying off the screen.
            const drawn = Array.from(element.querySelectorAll('span, dt')).filter(
                (child) => child.getClientRects().length > 0
            );
            const texts = drawn.map((child) => {
                const rect = child.getBoundingClientRect();
                return { left: rect.left, right: rect.right };
            });
            const { left, right } = element.getBoundingClientRect();
            return { left, right, readouts, texts };
        });

        expect(geometry.readouts).toHaveLength(4);
        for (const readout of geometry.readouts) {
            expect(readout.valueLeft).toBeGreaterThanOrEqual(readout.labelRight - 1);
        }
        expect(geometry.texts.length).toBeGreaterThan(geometry.readouts.length);
        for (const text of geometry.texts) {
            expect(text.left).toBeGreaterThanOrEqual(geometry.left - 1);
            expect(text.right).toBeLessThanOrEqual(geometry.right + 1);
        }
    });
});
