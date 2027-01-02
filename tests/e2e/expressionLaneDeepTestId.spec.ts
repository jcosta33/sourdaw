import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import {
    choosePianoRollScaleRoot,
    choosePianoRollScaleType,
    expectPianoRollOption,
    expectPianoRollScaleKey,
    togglePianoRollOption,
    togglePianoRollScaleKey,
    withPianoRollOptions,
} from './helpers/pianoRollToolbar';
import { expectNewMidiClip } from './helpers/timelineClips';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function focusWorkspace(page: Page): Promise<void> {
    await page.locator('#main-content').click();
}

async function addMidiTrack(page: Page): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    const input = page.getByPlaceholder('Type a command...', { exact: true });
    await expect(input).toBeVisible();
    await input.fill('Add MIDI Track');
    await page.getByRole('option', { name: 'Add MIDI Track' }).click();
    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(trackList).toBeVisible();
    await expect.poll(() => trackList.getByRole('row').count()).toBeGreaterThan(0);
}

async function openPianoRollOnNewClip(page: Page): Promise<void> {
    await addMidiTrack(page);
    const timeline = page.getByLabel('Timeline editor surface');
    await expect(timeline).toBeVisible();
    await timeline.click({ button: 'right', position: { x: 300, y: 30 } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await expectNewMidiClip(page, 'MIDI 1');
    await timeline.dblclick({ position: { x: 300, y: 30 } });
    await expect(page.getByLabel('Piano roll editor')).toBeVisible();
}

test.describe('Expression lanes on a new MIDI clip', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120_000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await focusWorkspace(page);
        await openPianoRollOnNewClip(page);
    });

    test('expression view follows instrument capabilities and recovers velocity by keyboard', async ({ page }) => {
        const options = page.getByRole('dialog', { name: 'Options', exact: true });
        const expression = options.getByRole('checkbox', { name: /^Second lane/ });
        const choice = options.getByRole('radiogroup', { name: 'Second lane shows' });
        const velocity = page.getByRole('group', { name: 'velocity lane', exact: true });
        const pressure = page.getByRole('group', { name: 'pressure lane', exact: true });
        await expect(velocity).toHaveCount(0);
        await withPianoRollOptions(page, async () => {
            await expect(expression).toHaveAttribute('aria-checked', 'false');
            await expression.click();
            await expect(expression).toHaveAttribute('aria-checked', 'true');
            await expect(choice).toHaveCount(0);
        });
        await expect(velocity).toBeVisible();

        const deviceId = await page.evaluate(async (entry) => {
            const { arrangement, command }: typeof import('./persistedHydrationEntry') = await import(entry);
            const trackId = arrangement.trackStore.value?.selectedTrackId;
            if (!trackId) {
                throw new Error('No selected MIDI track');
            }
            const id = crypto.randomUUID();
            await command.executeAppAction({
                type: 'addDevice',
                payload: { trackId, deviceId: id, deviceType: 'fermenter' },
            });
            return id;
        }, ENTRY);
        await withPianoRollOptions(page, async () => {
            await expect(choice.getByRole('radio')).toHaveText(['Velocity', 'Pressure', 'Slide', 'Pitch Bend']);
            await expect(choice.getByRole('radio', { name: 'Velocity' })).toHaveAttribute('aria-checked', 'true');
            await choice.getByRole('radio', { name: 'Pressure' }).click();
        });
        await expect(pressure).toBeVisible();
        await expect(velocity).toHaveCount(0);

        await page.evaluate(
            async ({ entry, deviceId }) => {
                const { command }: typeof import('./persistedHydrationEntry') = await import(entry);
                await command.executeAppAction({ type: 'removeDevice', payload: { deviceId } });
            },
            { entry: ENTRY, deviceId }
        );
        await expect(pressure).toBeVisible();
        await withPianoRollOptions(page, async () => {
            const recovery = choice.getByRole('radio', { name: 'Velocity' });
            await expression.focus();
            await page.keyboard.press('Tab');
            await expect(recovery).toBeFocused();
            await page.keyboard.press('Space');
            await expect(choice).toHaveCount(0);
            await expect(expression).toBeFocused();
            await expect(expression).toHaveAttribute('aria-checked', 'true');
        });
        await expect(velocity).toBeVisible();
        await expect(pressure).toHaveCount(0);
        await togglePianoRollOption(page, /^Second lane/);
        await expectPianoRollOption(page, /^Second lane/, false);
        await expect(velocity).toHaveCount(0);
    });

    test('changing the scale root updates folded keyboard rows while expression remains available', async ({
        page,
    }) => {
        const lane = page.getByRole('group', { name: 'velocity lane', exact: true });
        const slot = page.getByTestId('toolbar-scale');

        await togglePianoRollOption(page, /^Second lane/);
        await expect(lane).toBeVisible();
        await expect(slot).toHaveText('Chromatic');
        await choosePianoRollScaleType(page, 'Major');
        await expect(slot).toHaveText('C Major');
        await togglePianoRollScaleKey(page, 'Fold');
        await expectPianoRollScaleKey(page, 'Fold', true);
        const cSharp4Key = page.locator('[data-pitch="61"]');
        await expect(cSharp4Key).toHaveCount(0);

        await choosePianoRollScaleRoot(page, 'D');
        await expect(slot).toHaveText('D Major');
        await expect(cSharp4Key).toBeVisible();
        await expect(lane).toBeVisible();
    });

    test('fold, constrain, and expression view are simultaneously active', async ({ page }) => {
        const lane = page.getByRole('group', { name: 'velocity lane', exact: true });

        await togglePianoRollScaleKey(page, 'Fold');
        await togglePianoRollScaleKey(page, 'Constrain');
        await togglePianoRollOption(page, /^Second lane/);

        await expectPianoRollScaleKey(page, 'Fold', true);
        await expectPianoRollScaleKey(page, 'Constrain', true);
        await expectPianoRollOption(page, /^Second lane/, true);
        await expect(lane).toBeVisible();
    });
});
