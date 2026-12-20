import { env } from 'node:process';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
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

    test('keeps the widest integrated target readout inside its card', async ({ page }) => {
        const targetButton = page
            .locator('button[aria-haspopup="listbox"]')
            .filter({ hasText: /Target/i })
            .first();
        await expect(targetButton).toBeVisible();
        await targetButton.click();
        const listbox = page.getByRole('listbox', { name: 'Streaming loudness targets' });
        await listbox.getByRole('option').first().click();

        const integrated = page.locator('[aria-label^="Integrated LUFS:"]');
        await expect(integrated).toBeVisible();
        const line = integrated.locator('..');
        await expect(line.locator('span')).toHaveCount(2);
        await page.evaluate(async (entry) => {
            const { arrangement, crust }: typeof import('./persistedHydrationEntry') = await import(entry);
            const state = arrangement.trackStore.value;
            const track = state?.tracks.find((candidate) => candidate.id === state.selectedTrackId);
            const devices = track?.devices.filter((device) => device.type === 'crust') ?? [];
            if (devices.length !== 1) {
                throw new Error('Expected one Crust on selected track');
            }
            crust.updateCrustMeters(devices[0].id, { lufsIntegrated: -14, truepeakMax: -0.7, truepeakExceeded: true });
        }, ENTRY);
        await expect(integrated).toHaveText('-14.0');
        await expect(page.getByLabel('Held true peak: -0.7 dBTP')).toBeVisible();
        await expect(page.getByText('Ceiling exceeded', { exact: true })).toBeVisible();
        await expect(line.locator('span')).toHaveCount(3);
        await line.evaluate((element) => {
            const spans = [...element.querySelectorAll('span')];
            const value = spans.at(0);
            const unit = spans.at(1);
            const delta = spans.at(2);
            if (!value || !unit || !delta) {
                throw new Error('Expected integrated value, unit and target delta');
            }
            value.textContent = '-100.0';
            delta.textContent = '(+100.0)';
        });

        const geometry = await line.evaluate((element) => {
            const card = element.closest('section');
            if (!card) {
                throw new Error('Expected the loudness card');
            }
            const cardStyle = getComputedStyle(card);
            const contentRight = card.getBoundingClientRect().right - Number.parseFloat(cardStyle.paddingRight);
            const children = Array.from(element.querySelectorAll('span'), (child) => {
                const rect = child.getBoundingClientRect();
                return { left: rect.left, right: rect.right };
            });
            return { contentRight, contentLeft: element.getBoundingClientRect().left, children };
        });

        const reset = page.getByRole('button', { name: 'Reset peak', exact: true });
        await expect(reset).toBeVisible();
        const resetBounds = await reset.boundingBox();
        expect(resetBounds).not.toBeNull();
        if (!resetBounds) {
            throw new Error('Reset peak has no bounds');
        }
        expect(resetBounds.height).toBeGreaterThanOrEqual(24);
        expect(resetBounds.width).toBeGreaterThanOrEqual(24);
        await expect(page.getByRole('meter', { name: 'Processed peak' })).toBeVisible();
        await expect(page.getByRole('meter', { name: 'Gain reduction' })).toBeVisible();
        const exceeded = page.getByText('Ceiling exceeded', { exact: true });
        await expect(page.getByLabel('Held true peak: -0.7 dBTP')).toBeVisible();
        await expect(exceeded).toBeVisible();
        const peakCard = reset.locator('xpath=ancestor::section');
        const cardBounds = await peakCard.boundingBox();
        const statusBounds = await exceeded.boundingBox();
        if (!cardBounds || !statusBounds) {
            throw new Error('Peak status has no bounds');
        }
        expect(statusBounds.x + statusBounds.width).toBeLessThanOrEqual(cardBounds.x + cardBounds.width);
        expect(statusBounds.y + statusBounds.height).toBeLessThanOrEqual(cardBounds.y + cardBounds.height);
        expect(resetBounds.x + resetBounds.width).toBeLessThanOrEqual(cardBounds.x + cardBounds.width);

        for (const child of geometry.children) {
            expect(child.left).toBeGreaterThanOrEqual(geometry.contentLeft - 1);
            expect(child.right).toBeLessThanOrEqual(geometry.contentRight + 1);
        }
    });
});
