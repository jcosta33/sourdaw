import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

async function openYeast(page: import('@playwright/test').Page): Promise<void> {
    await page.getByRole('button', { name: 'MIDI Keys & synths' }).click();
    const browser = page.getByRole('complementary', { name: 'Browser panel' });
    await browser.getByRole('tab', { name: 'Effects', exact: true }).click();
    await browser.getByRole('button', { name: 'MIDI Effects' }).click();
    await browser.getByRole('button', { name: /^Yeast MIDI FX/ }).click();
    await expect(page.getByRole('dialog', { name: 'Yeast', exact: true })).toBeVisible();
}

test.describe('Yeast MIDI FX rack — deep', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openYeast(page);
    });

    test('shows a processor in the chain and opens inspection by keyboard', async ({ page }) => {
        const panel = page.getByRole('region', { name: 'Yeast rack panel' });
        await panel.getByRole('button', { name: 'Rack', exact: true }).click();
        const chain = panel.getByRole('region', { name: 'Rack chain' });
        await expect(chain.getByText('No processors yet.')).toBeVisible();

        const standard = panel.getByRole('group', { name: 'Standard' });
        await standard.getByRole('button', { name: '+ Arpeggiator', exact: true }).click();
        const inspect = chain.getByRole('button', { name: 'Inspect Arpeggiator' });
        await expect(inspect).toHaveAttribute('aria-expanded', 'false');
        await expect(chain.getByRole('button', { name: 'Arpeggiator enabled' })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        await inspect.press('Enter');
        await expect(inspect).toHaveAttribute('aria-expanded', 'true');
        await expect(chain.getByRole('combobox', { name: 'Mode', exact: true })).toBeVisible();
    });

    test('switches from Phrase to Notes without hiding the rack frame', async ({ page }) => {
        const panel = page.getByRole('region', { name: 'Yeast rack panel' });
        await expect(panel.getByRole('button', { name: 'Phrase', exact: true })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        await expect(panel.getByRole('button', { name: 'Add Arpeggiator' })).toBeVisible();
        const dialog = page.getByRole('dialog', { name: 'Yeast', exact: true });
        await dialog.getByLabel('Resize Yeast width', { exact: true }).press('Home');
        await dialog.getByLabel('Resize Yeast height', { exact: true }).press('Home');
        await expect
            .poll(async () => {
                const box = await dialog.boundingBox();
                return box && [Math.round(box.width), Math.round(box.height)];
            })
            .toEqual([320, 160]);
        const add = panel.getByRole('button', { name: 'Add Arpeggiator' });
        const toolbarArp = panel.getByRole('button', { name: 'Arp Off' });
        await toolbarArp.focus();
        await page.keyboard.press('Tab');
        await expect(panel.getByRole('region', { name: 'Rack controls' })).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(add).toBeFocused();
        await page.keyboard.press('Space');
        await expect(panel.getByRole('combobox', { name: 'Mode' })).toBeFocused();
        const arpControls = panel.getByRole('region', { name: 'Arpeggiator controls' });
        await expect(arpControls).toBeVisible();

        const notes = panel.getByRole('button', { name: 'Notes', exact: true });
        await notes.press('Space');
        await expect(notes).toHaveAttribute('aria-pressed', 'true');
        await expect(panel.getByRole('heading', { name: 'Rack frame' })).toBeVisible();
        await expect(panel.getByRole('region', { name: 'Note activity' })).toBeVisible();
        await expect(panel.getByRole('region', { name: 'Scheduled event preview' })).toBeVisible();
        await expect(arpControls).toHaveCount(0);

        const phrase = panel.getByRole('button', { name: 'Phrase', exact: true });
        await phrase.press('Space');
        await expect(phrase).toHaveAttribute('aria-pressed', 'true');
        await expect(arpControls).toBeVisible();
        const remove = panel.getByRole('button', { name: 'Arp On' });
        await remove.focus();
        await page.keyboard.press('Space');
        await expect(panel.getByRole('button', { name: 'Arp Off' })).toBeFocused();
        await expect(add).toBeVisible();
    });

    test('aligns Rack cards and scrolls only the keyboard-focusable controls at the host floor', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const dialog = page.getByRole('dialog', { name: 'Yeast', exact: true });
        const panelBody = dialog.getByTestId('floating-device-panel-body');
        const panel = panelBody.getByRole('region', { name: 'Yeast rack panel' });
        const controls = panel.getByRole('region', { name: 'Rack controls' });
        const rack = panel.getByRole('button', { name: 'Rack', exact: true });
        await rack.click();

        const chain = controls.getByRole('region', { name: 'Rack chain' });
        const add = controls.getByRole('region', { name: 'Add processor' });
        await expect
            .poll(async () => {
                const a = await chain.boundingBox();
                const b = await add.boundingBox();
                return (
                    a !== null &&
                    b !== null &&
                    b.x >= a.x + a.width &&
                    Math.abs(a.y - b.y) < 1 &&
                    Math.abs(a.y + a.height - b.y - b.height) < 1
                );
            })
            .toBe(true);

        await dialog.getByLabel('Resize Yeast width', { exact: true }).press('Home');
        await dialog.getByLabel('Resize Yeast height', { exact: true }).press('Home');
        await expect
            .poll(async () => {
                const box = await dialog.boundingBox();
                return box && [Math.round(box.width), Math.round(box.height)];
            })
            .toEqual([320, 160]);

        await expect
            .poll(async () => {
                const a = await chain.boundingBox();
                const b = await add.boundingBox();
                return (
                    a !== null &&
                    b !== null &&
                    b.y >= a.y + a.height &&
                    Math.abs(a.x - b.x) < 1 &&
                    Math.abs(a.width - b.width) < 1
                );
            })
            .toBe(true);
        for (const surface of [panelBody, panel, controls]) {
            await expect.poll(() => surface.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
        }
        const arp = panel.getByRole('button', { name: 'Arp Off' });
        await arp.focus();
        await page.keyboard.press('Tab');
        await expect(controls).toBeFocused();
        await page.keyboard.press('PageDown');
        await expect.poll(() => controls.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        await expect.poll(() => panelBody.evaluate((element) => element.scrollTop)).toBe(0);
        await expect(rack).toBeInViewport();
        await expect(arp).toBeInViewport();

        await panel.getByRole('button', { name: 'Notes', exact: true }).press('Enter');
        const frame = panel.getByRole('heading', { name: 'Rack frame' });
        const frameBox = await frame.boundingBox();
        if (!frameBox) {
            throw new Error('The Rack frame has no pointer target');
        }
        const preview = controls.getByRole('region', { name: 'Scheduled event preview' });
        const canvas = preview.getByRole('img');
        await arp.focus();
        await page.keyboard.press('Tab');
        await expect(controls).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(canvas).toBeFocused();
        await expect.poll(() => controls.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        await expect.poll(() => panelBody.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
        await expect(preview.getByRole('status')).toContainText('Scheduling latency');

        await page.mouse.move(frameBox.x + frameBox.width / 2, frameBox.y + frameBox.height / 2);
        await page.mouse.wheel(0, 400);
        await expect.poll(() => panelBody.evaluate((element) => element.scrollTop)).toBe(0);
        expect(await frame.boundingBox()).toEqual(frameBox);
        await expect(arp).toBeInViewport();
        await rack.click();

        await panel.getByRole('button', { name: 'Notes', exact: true }).press('Enter');
        const keyboard = controls.getByRole('region', { name: 'Note activity' });
        await expect
            .poll(() =>
                keyboard.evaluate((section) => {
                    const keys = section.querySelectorAll<HTMLElement>('div[style*="left"]');
                    const rightEdges = Array.from(keys, (key) => key.getBoundingClientRect().right);
                    const keyboardBounds = keys[0].parentElement?.getBoundingClientRect();
                    return (
                        keyboardBounds !== undefined &&
                        keys.length === 60 &&
                        Math.abs(Math.max(...rightEdges) - keyboardBounds.right) < 1
                    );
                })
            )
            .toBe(true);
    });

    test('adds standard and generative processors to the same chain', async ({ page }) => {
        const panel = page.getByRole('region', { name: 'Yeast rack panel' });
        await panel.getByRole('button', { name: 'Rack', exact: true }).click();
        const chain = panel.getByRole('region', { name: 'Rack chain' });
        await expect(chain.getByText('No processors yet.')).toBeVisible();

        await panel.getByRole('group', { name: 'Standard' }).getByRole('button', { name: '+ Scale Quantizer' }).click();
        await expect(chain.getByRole('button', { name: 'Inspect Scale Quantizer' })).toBeVisible();
        await panel.getByRole('group', { name: 'Generative' }).getByRole('button', { name: '+ Euclidean' }).click();
        await expect(chain.getByRole('button', { name: 'Inspect Euclidean' })).toBeVisible();
    });
});
