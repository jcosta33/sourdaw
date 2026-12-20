import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test('Grinder exposes signal order and selected preset and amp', async ({ page }) => {
    await setupWorkspace(page);
    await launch_new_project(page);
    await page.locator('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record or import' }).click();
    await page.getByLabel('Add device').click();
    await page.getByRole('menuitem', { name: /Grinder/i }).click();
    await page
        .getByRole('complementary', { name: 'Inspector panel', exact: true })
        .getByText('Grinder', { exact: true })
        .click();
    const panel = page.getByRole('dialog', { name: 'Grinder', exact: true });
    const controls = panel.getByRole('region', { name: 'Grinder controls' });
    const sections = controls.getByRole('group', { name: 'Grinder sections' });
    await sections.getByRole('button', { name: 'Presets', exact: true }).click();
    const presets = panel.getByRole('complementary', { name: 'Grinder presets' });
    const clean = presets.getByRole('button', { name: /^Clean Twin/ });
    await clean.focus();
    await page.keyboard.press('Enter');
    await expect(clean).toBeFocused();
    await expect(clean).toHaveAttribute('aria-pressed', 'true');
    await expect(clean.locator('svg.lucide-check[aria-hidden="true"]')).toBeVisible();
    const gain = controls.getByRole('slider', { name: 'Gain', exact: true });
    const initialGain = await gain.getAttribute('aria-valuenow');
    expect(initialGain).toBe('3');
    await gain.focus();
    await page.keyboard.press('ArrowDown');
    await expect(gain).toBeFocused();
    await expect(gain).toHaveAttribute('aria-valuenow', '2.9');
    await expect(clean).toHaveAttribute('aria-pressed', 'true');
    await expect(clean.locator('svg.lucide-check[aria-hidden="true"]')).toBeVisible();
    for (const section of ['Presets', 'Amp']) {
        await sections.getByRole('button', { name: section, exact: true }).click();
        const names = await controls
            .getByRole('slider')
            .evaluateAll((sliders) =>
                sliders
                    .map((slider) => slider.getAttribute('aria-label'))
                    .filter((name) => ['Gain', 'Bass', 'Mid', 'Treble', 'Master'].includes(name ?? ''))
            );
        expect(names).toEqual(['Gain', 'Bass', 'Mid', 'Treble', 'Master']);
    }
    const amp = controls.getByRole('button', { name: 'Clean Twin American · 6L6 Headroom, bloom, glass' });
    await expect(amp).toHaveAttribute('aria-pressed', 'true');
    await expect(amp.locator('svg.lucide-check[aria-hidden="true"]')).toBeVisible();
    const crunch = controls.getByRole('button', { name: /^Crunch JCM/ });
    await crunch.focus();
    await page.keyboard.press('Enter');
    await expect(crunch).toBeFocused();
    await expect(crunch).toHaveAttribute('aria-pressed', 'true');
    await expect(crunch.locator('svg.lucide-check[aria-hidden="true"]')).toBeVisible();
    await expect(amp).toHaveAttribute('aria-pressed', 'false');
});
