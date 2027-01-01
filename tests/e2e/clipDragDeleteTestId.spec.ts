import { type Locator, type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { open_inspector_row } from './helpers/inspectorRows';
import { expectNewMidiClip } from './helpers/timelineClips';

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

async function addMidiClip(page: Page): Promise<void> {
    const canvas = page.getByLabel('Timeline editor surface');
    await expect(canvas).toBeVisible();
    await canvas.click({ button: 'right', position: { x: 300, y: 30 } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await expectNewMidiClip(page, 'MIDI 1');
}

async function tabToControl(page: Page, anchor: Locator, control: Locator): Promise<void> {
    await anchor.focus();
    for (let press = 0; press < 50; press += 1) {
        await page.keyboard.press('Tab');
        if (await control.evaluate((element) => element === document.activeElement)) {
            break;
        }
    }
    await expect(control).toBeFocused();
}

async function pressAndObserveKeydown(page: Page, key: string) {
    const captured = await page.evaluateHandle(() => {
        const state: { event?: KeyboardEvent } = {};
        window.addEventListener(
            'keydown',
            (event) => {
                state.event = event;
            },
            { capture: true, once: true }
        );
        return state;
    });

    try {
        await page.keyboard.press(key);
        return await captured.evaluate(({ event }) => ({ key: event?.key, defaultPrevented: event?.defaultPrevented }));
    } finally {
        await captured.dispose();
    }
}

test.describe('Clip delete', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await focusWorkspace(page);
        await addMidiTrack(page);
        await addMidiClip(page);
    });

    test('Backspace removes the selected MIDI clip', async ({ page }) => {
        const canvas = page.getByLabel('Timeline editor surface');
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        const clipInInspector = inspector.getByRole('button', {
            name: 'Select or drag New midi clip as groove source',
            exact: true,
        });
        await open_inspector_row(page, 'Clips');
        await expect(clipInInspector).toBeVisible();

        await canvas.click({ position: { x: 300, y: 30 } });
        await page.keyboard.press('Backspace');
        await expect(clipInInspector).toHaveCount(0);
        await expect(inspector.getByRole('button', { name: 'Clips 0', exact: true })).toBeVisible();
    });

    for (const key of ['Delete', 'Backspace']) {
        test(`Effects Browser focus keeps ${key} from deleting the selected clip`, async ({ page }) => {
            const browser = page.getByRole('complementary', { name: 'Browser panel' });
            if (!(await browser.isVisible())) {
                await page.getByRole('button', { name: 'Toggle browser' }).click();
            }
            const effects = browser.getByRole('tab', { name: 'Effects', exact: true });
            await effects.click();

            const canvas = page.getByLabel('Timeline editor surface');
            await canvas.click({ position: { x: 300, y: 30 } });
            await open_inspector_row(page, 'Clips');
            const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
            const clip = inspector.getByRole('button', {
                name: 'Select or drag New midi clip as groove source',
                exact: true,
            });
            await expect(clip).toBeVisible();

            const category = browser.getByRole('button', { name: 'EQ & Filter' });
            await tabToControl(page, effects, category);
            expect(await pressAndObserveKeydown(page, key)).toEqual({ key, defaultPrevented: false });
            await expect(clip).toBeVisible();

            await browser.getByRole('button', { name: 'Effect Chains', exact: true }).click();
            const back = browser.getByRole('button', { name: 'Effect Chains, back' });
            const chain = browser.getByRole('button', { name: /^Vocal Presence EQ/ });
            await tabToControl(page, back, chain);
            expect(await pressAndObserveKeydown(page, key)).toEqual({ key, defaultPrevented: false });
            await expect(clip).toBeVisible();

            await canvas.click({ position: { x: 300, y: 30 } });
            expect(await pressAndObserveKeydown(page, key)).toEqual({ key, defaultPrevented: true });
            await expect(clip).toHaveCount(0);
            await page.keyboard.press(`${MOD}+z`);
            await expect(clip).toBeVisible();
        });
    }
});
