import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const EXPECTED_BROWSER_INSTRUMENT_CARDS = ['Fermenter', 'Toaster', 'Levain', 'Grand Boule'] as const;

test.describe('Instrument Panels — Synths & Samplers', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.keyboard.press(`${MOD}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();
    });

    test('Play Dough exposes the exact House Specials instrument-card census', async ({ page }) => {
        const browser = page.getByRole('complementary', { name: 'Browser panel' });
        const playDoughCards = browser.getByRole('group', { name: 'Play Dough', exact: true });
        await expect(playDoughCards.getByRole('button')).toHaveCount(EXPECTED_BROWSER_INSTRUMENT_CARDS.length);
        for (const label of EXPECTED_BROWSER_INSTRUMENT_CARDS) {
            const card = playDoughCards.getByRole('button', { name: new RegExp(`^${label}\\b`, 'i') });
            await expect(card).toHaveCount(1);
        }
        await expect(playDoughCards.getByRole('button', { name: /^Crumbs\b/i })).toHaveCount(0);
    });

    test('Default MIDI track has synth device shown in inspector', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        // The rack card is the device's stable handle. `getByText('Synth')` also
        // matched the track-role `<option value="synth">` rendered above the
        // rack, which is why this reads the card and its own controls.
        const device_cards = inspector.locator('[data-testid^="device-card-"]');
        await expect(device_cards).toHaveCount(1);
        await expect(device_cards.filter({ hasText: 'Synth' })).toBeVisible();
        await expect(inspector.getByRole('button', { name: /Bypass Synth/i })).toBeVisible();
        await expect(inspector.getByRole('button', { name: /Remove Synth/i })).toBeVisible();
    });

    test('Can add Toaster instrument from browser and verify device changes', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        const device_cards = inspector.locator('[data-testid^="device-card-"]');
        const toaster_card = device_cards.filter({ hasText: 'Toaster' });
        // Before the click the selected MIDI track's rack holds the Synth only.
        await expect(toaster_card).toHaveCount(0);

        const browser = page.getByRole('complementary', { name: 'Browser panel' });
        const toaster = browser.getByRole('button', { name: /Toaster/i });
        await toaster.click();

        // Toaster Kit creation selects the new track, so its rack card is the
        // post-click state: the case fails when nothing was added rather than
        // passing on the Synth device that was already there.
        await expect(toaster_card).toHaveCount(1, { timeout: 15_000 });
    });

    test('Can bypass and re-enable default synth device', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        const bypass = inspector.getByRole('button', { name: /Bypass Synth/i });
        await bypass.click();
        await expect(inspector.getByRole('button', { name: /Enable Synth/i })).toBeVisible({ timeout: 5000 });

        await inspector.getByRole('button', { name: /Enable Synth/i }).click();
        await expect(inspector.getByRole('button', { name: /Bypass Synth/i })).toBeVisible({ timeout: 5000 });
    });

    test('Browser Effects tab is accessible', async ({ page }) => {
        const browser = page.getByRole('complementary', { name: 'Browser panel' });
        await browser.getByRole('tab', { name: 'Effects', exact: true }).click();
        await page.waitForTimeout(500);
        await expect(browser).toBeVisible();
        await expect(browser.getByRole('button').first()).toBeVisible();
    });

    test('keeps Grand Boule performance labels beside their controls when resized', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const browser = page.getByRole('complementary', { name: 'Browser panel' });
        await browser.getByRole('button', { name: /^Grand Boule\b/i }).click();
        const panel = page.getByRole('region', { name: 'Grand Boule controls' });
        const dialog = page.getByRole('dialog', { name: 'Grand Boule', exact: true });
        await dialog.getByRole('button', { name: 'Presets', exact: true }).click();
        await page.getByRole('button', { name: 'Warm Crumb', exact: true }).click();
        await page.keyboard.press('Escape');

        const checkAdjacency = async () => {
            for (const [role, name] of [
                ['button', 'Una corda'],
                ['button', 'Sostenuto'],
                ['combobox', 'Temperament'],
            ] as const) {
                const label = panel.getByText(name, { exact: true });
                const control = panel.getByRole(role, { name, exact: true });
                await expect(label).toBeVisible();
                await expect(control).toBeVisible();
                const text = await label.evaluate((element) => {
                    const node = [...element.childNodes].find(
                        (child) => child.nodeType === Node.TEXT_NODE && child.textContent?.trim()
                    );
                    if (!node) {
                        throw new Error('Label text node missing');
                    }
                    const range = document.createRange();
                    range.selectNodeContents(node);
                    const rect = range.getBoundingClientRect();
                    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
                });
                const box = await control.boundingBox();
                if (!box) {
                    throw new Error('Control bounds missing');
                }
                const xGap = Math.max(0, box.x - text.right, text.left - (box.x + box.width));
                const yGap = Math.max(0, box.y - text.bottom, text.top - (box.y + box.height));
                // A close horizontal or wrapped vertical neighbour must overlap on the other axis.
                expect(
                    (xGap <= 32 && yGap === 0) || (yGap <= 32 && xGap === 0),
                    `${name} gap x=${xGap} y=${yGap}`
                ).toBe(true);
            }
            const widths = await panel.evaluate((element) => ({
                scroll: element.scrollWidth,
                client: element.clientWidth,
            }));
            expect(widths.scroll).toBeLessThanOrEqual(widths.client);
        };
        await checkAdjacency();
        const widthHandle = page.getByRole('separator', { name: 'Resize Grand Boule width' });
        await widthHandle.focus();
        await page.keyboard.press('Home');
        await expect
            .poll(async () => [
                await widthHandle.getAttribute('aria-valuenow'),
                await widthHandle.getAttribute('aria-valuemin'),
            ])
            .toEqual([
                await widthHandle.getAttribute('aria-valuemin'),
                await widthHandle.getAttribute('aria-valuemin'),
            ]);
        await checkAdjacency();
        await page.keyboard.press('End');
        await expect
            .poll(async () => Number(await widthHandle.getAttribute('aria-valuenow')))
            .toBeGreaterThan(Number(await widthHandle.getAttribute('aria-valuemin')));
        await checkAdjacency();
        const toggle = panel.getByRole('button', { name: 'Una corda', exact: true });
        const otherToggle = panel.getByRole('button', { name: 'Sostenuto', exact: true });
        await expect(toggle).toHaveAttribute('aria-pressed', 'false');
        await expect(otherToggle).toHaveAttribute('aria-pressed', 'false');
        await toggle.focus();
        await page.keyboard.press('Space');
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');
        await expect(otherToggle).toHaveAttribute('aria-pressed', 'false');
    });
});
