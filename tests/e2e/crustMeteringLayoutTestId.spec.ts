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

    test('keeps the widest integrated target readout inside its card', async ({ page }, testInfo) => {
        const targetButton = page
            .locator('button[aria-haspopup="listbox"]')
            .filter({ hasText: /Target/i })
            .first();
        await expect(targetButton).toBeVisible();
        await targetButton.click();
        const listbox = page.getByRole('listbox', { name: 'Streaming loudness targets' });
        await listbox.getByRole('option', { name: /Spotify \/ Apple Music/ }).click();

        const region = page.getByRole('region', { name: 'Crust controls' });
        await expect(region).toBeVisible();
        const idle = await region.locator('[aria-label^="Integrated LUFS:"]').getAttribute('aria-label');
        expect(idle).not.toBeNull();
        await testInfo.attach('observed-idle-integrated-label', { body: idle ?? 'missing', contentType: 'text/plain' });
        const evidence = await page.evaluate(async (entry) => {
            const { arrangement, crust, flushSync }: typeof import('./persistedHydrationEntry') = await import(entry);
            const state = arrangement.trackStore.value;
            if (!state) {
                throw new Error('Track state missing');
            }
            const track = state.tracks.find((candidate) => candidate.id === state.selectedTrackId);
            const devices = track?.devices.filter((device) => device.type === 'crust') ?? [];
            if (devices.length !== 1) {
                throw new Error('Expected one Crust on selected track');
            }
            const region = document.querySelector('[aria-label="Crust controls"]');
            if (!region) {
                throw new Error('Crust controls missing');
            }
            flushSync(() => crust.updateCrustMeters(devices[0].id, crust.INITIAL_METERS));
            const missing = region.querySelector('[aria-label="Integrated LUFS: no data"]');
            if (
                !missing ||
                missing.textContent !== '—' ||
                missing.parentElement?.querySelectorAll('span').length !== 2
            ) {
                throw new Error('Missing integrated value or unexpected target delta');
            }
            const missingLabel = missing.getAttribute('aria-label');
            flushSync(() =>
                crust.updateCrustMeters(devices[0].id, {
                    lufsIntegrated: -14,
                    truepeakMax: -0.7,
                    truepeakExceeded: true,
                })
            );
            const integrated = region.querySelector('[aria-label="Integrated LUFS: -14.0"]');
            const held = region.querySelector('[aria-label="Held true peak: -0.7 dBTP"]');
            const reset = region.querySelector<HTMLButtonElement>('button[aria-label="Reset peak"]');
            const line = integrated?.parentElement;
            const spans = line?.querySelectorAll('span');
            const card = line?.closest('section');
            const peakCard = reset?.closest('section');
            if (!peakCard) {
                throw new Error('Peak card missing');
            }
            const status = Array.from(peakCard.querySelectorAll('*')).find(
                (element) => element.textContent === 'Ceiling exceeded'
            );
            if (
                !integrated ||
                integrated.textContent !== '-14.0' ||
                !held ||
                !reset ||
                !line ||
                !spans ||
                spans.length !== 3 ||
                !card ||
                !status
            ) {
                throw new Error('Valid meter fixture did not render');
            }
            const readouts = Array.from(spans);
            const value = readouts.at(0);
            const unit = readouts.at(1);
            const delta = readouts.at(2);
            if (!value || !unit || !delta || unit.textContent !== 'LUFS' || held.textContent !== '-0.7 dBTP') {
                throw new Error('Expected integrated value and target delta');
            }
            const peak = region.querySelector('[role="meter"][aria-label="Processed peak"]');
            const reduction = region.querySelector('[role="meter"][aria-label="Gain reduction"]');
            if (!peak || !reduction) {
                throw new Error('Expected both meters');
            }
            const validValue = value.textContent;
            const validDelta = delta.textContent?.replaceAll(/\s+/g, '') ?? '';
            if (validDelta !== '(0.0)') {
                throw new Error('Unexpected target delta');
            }
            value.textContent = '-100.0';
            delta.textContent = '(+100.0)';
            const rect = (element: Element) => {
                const bounds = element.getBoundingClientRect();
                return {
                    left: bounds.left,
                    right: bounds.right,
                    top: bounds.top,
                    bottom: bounds.bottom,
                    width: bounds.width,
                    height: bounds.height,
                    visibility: getComputedStyle(element).visibility,
                };
            };
            const cardStyle = getComputedStyle(card);
            return {
                missing: missingLabel,
                validValue,
                validDelta,
                contentLeft: line.getBoundingClientRect().left,
                contentRight: card.getBoundingClientRect().right - Number.parseFloat(cardStyle.paddingRight),
                children: readouts.map(rect),
                reset: rect(reset),
                status: rect(status),
                held: rect(held),
                peakCard: rect(peakCard),
                peak: rect(peak),
                reduction: rect(reduction),
            };
        }, ENTRY);
        expect(evidence.missing).toBe('Integrated LUFS: no data');
        expect(evidence.validValue).toBe('-14.0');
        expect(evidence.validDelta).toBe('(0.0)');
        for (const item of [evidence.peak, evidence.reduction, evidence.status, evidence.held, evidence.reset]) {
            expect(item.width).toBeGreaterThan(0);
            expect(item.height).toBeGreaterThan(0);
            expect(item.visibility).toBe('visible');
        }
        expect(evidence.reset.width).toBeGreaterThanOrEqual(24);
        expect(evidence.reset.height).toBeGreaterThanOrEqual(24);
        for (const item of [evidence.reset, evidence.status, evidence.held]) {
            expect(item.left).toBeGreaterThanOrEqual(evidence.peakCard.left);
            expect(item.right).toBeLessThanOrEqual(evidence.peakCard.right);
            expect(item.top).toBeGreaterThanOrEqual(evidence.peakCard.top);
            expect(item.bottom).toBeLessThanOrEqual(evidence.peakCard.bottom);
        }
        for (const child of evidence.children) {
            expect(child.left).toBeGreaterThanOrEqual(evidence.contentLeft - 1);
            expect(child.right).toBeLessThanOrEqual(evidence.contentRight + 1);
        }
    });
});
