import assert from 'node:assert/strict';
import { platform } from 'node:process';

import { type FrameLocator, type Locator, type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS, PREFERENCES_STORAGE_KEY } from './e2eUtils';

async function addMidiTrackFromPalette(page: Page, app: FrameLocator): Promise<void> {
    await page.keyboard.press(platform === 'darwin' ? 'Meta+k' : 'Control+k');
    const input = app.getByPlaceholder('Type a command...', { exact: true });
    await expect(input).toBeVisible();
    await input.fill('Add MIDI Track');
    await app.getByRole('option', { name: 'Add MIDI Track' }).click();
}

async function setScaleTo125(page: Page, app: FrameLocator): Promise<void> {
    await app.getByRole('button', { name: 'Open Preferences', exact: true }).click();
    const preferences = app.getByRole('dialog').filter({ hasText: /Preferences/i });
    await preferences.getByRole('button', { name: 'Appearance', exact: true }).click();
    const scale = preferences.getByRole('slider', { name: 'UI Scale', exact: true });
    await scale.press('Home');
    for (let step = 0; step < 15; step += 1) {
        await scale.press('ArrowRight');
    }
    await expect(scale).toHaveAttribute('aria-valuenow', '125');
    await preferences.getByRole('button', { name: 'Done', exact: true }).click();
    const frame = page.frames().find((candidate) => candidate.parentFrame() === page.mainFrame());
    assert(frame !== undefined, 'application iframe frame is missing after changing UI scale');
    await expect.poll(() => frame.evaluate(() => innerWidth)).toBe(1152);
}

async function expectHeaderControlReachable(control: Locator, name: string): Promise<void> {
    const geometry = await control.evaluate((element) => {
        const mixer = element.closest<HTMLElement>('[role="region"][aria-label="Mixer panel"]');
        const header = element.closest<HTMLElement>('[data-slot="header-band"]');
        if (!mixer || !header) {
            throw new Error('Mixer header geometry is unavailable');
        }
        const mixerRect = mixer.getBoundingClientRect();
        const headerRect = header.getBoundingClientRect();
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return {
            headerOverflow: Math.max(
                headerRect.left - rect.left,
                rect.right - headerRect.right,
                headerRect.top - rect.top,
                rect.bottom - headerRect.bottom
            ),
            mixerOverflow: Math.max(
                mixerRect.left - rect.left,
                rect.right - mixerRect.right,
                mixerRect.top - rect.top,
                rect.bottom - mixerRect.bottom
            ),
            headerBandOverflow: Math.max(
                mixerRect.left - headerRect.left,
                headerRect.right - mixerRect.right,
                mixerRect.top - headerRect.top,
                headerRect.bottom - mixerRect.bottom
            ),
            hit: hit === element || (hit !== null && element.contains(hit)),
        };
    });

    expect(geometry.headerOverflow, `${name} stays in the header`).toBeLessThanOrEqual(0.5);
    expect(geometry.mixerOverflow, `${name} stays in the dock`).toBeLessThanOrEqual(0.5);
    expect(geometry.headerBandOverflow, 'The header stays in the dock').toBeLessThanOrEqual(0.5);
    expect(geometry.hit, `${name} receives its center point`).toBe(true);
}

async function expectHeaderControlsShareOneRow(controls: readonly Locator[]): Promise<void> {
    const centers = await Promise.all(
        controls.map((control) =>
            control.evaluate((element) => {
                const rect = element.getBoundingClientRect();
                return rect.top + rect.height / 2;
            })
        )
    );
    const spread = Math.max(...centers) - Math.min(...centers);
    expect(spread, 'Mixer header controls share one action row').toBeLessThanOrEqual(1);
}

async function expectMixerGridFitsViewport(viewport: Locator): Promise<void> {
    const geometry = await viewport.evaluate((element) => {
        const grid = element.querySelector<HTMLElement>('[role="grid"][aria-label="Mixer channels"]');
        if (!grid) {
            throw new Error('Mixer grid geometry is unavailable');
        }
        const viewportRect = element.getBoundingClientRect();
        const gridRect = grid.getBoundingClientRect();
        const names = Array.from(grid.querySelectorAll<HTMLElement>('.mixer-strip-name'));
        const firstName = grid.querySelector<HTMLElement>('.mixer-strip-name');
        if (!firstName) {
            throw new Error('Mixer strip name geometry is unavailable');
        }
        const firstNameRect = firstName.getBoundingClientRect();
        const hit = document.elementFromPoint(
            firstNameRect.left + firstNameRect.width / 2,
            firstNameRect.top + firstNameRect.height / 2
        );
        return {
            scrollTop: element.scrollTop,
            verticalOverflow: element.scrollHeight - element.clientHeight,
            gridTopOverflow: viewportRect.top - gridRect.top,
            gridBottomOverflow: gridRect.bottom - viewportRect.bottom,
            gridHeight: gridRect.height,
            nameOverflows: names.map((name) => {
                const rect = name.getBoundingClientRect();
                return Math.max(viewportRect.top - rect.top, rect.bottom - viewportRect.bottom);
            }),
            firstNameOverflow: Math.max(
                viewportRect.left - firstNameRect.left,
                firstNameRect.right - viewportRect.right
            ),
            firstNameHit: hit === firstName || (hit !== null && firstName.contains(hit)),
        };
    });

    expect(geometry.scrollTop, 'Mixer viewport starts at its initial scroll position').toBe(0);
    expect(geometry.verticalOverflow, 'Mixer viewport has no vertical overflow').toBeLessThanOrEqual(0.5);
    expect(geometry.gridTopOverflow, 'Mixer grid starts inside the viewport').toBeLessThanOrEqual(0.5);
    expect(geometry.gridBottomOverflow, 'Mixer grid bottom stays inside the viewport').toBeLessThanOrEqual(0.5);
    expect(geometry.gridHeight, 'Mixer grid keeps its 205px minimum').toBeGreaterThanOrEqual(204.5);
    expect(geometry.firstNameOverflow, 'First channel name stays horizontally in view').toBeLessThanOrEqual(0.5);
    expect(geometry.firstNameHit, 'First channel name receives its center point').toBe(true);
    for (const [index, overflow] of geometry.nameOverflows.entries()) {
        expect(overflow, `Channel name ${index + 1} stays vertically in view`).toBeLessThanOrEqual(0.5);
    }
}

test('narrow Mixer exposes and uses horizontal channel scrolling', async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(
        ({ preferencesKey }) => {
            window.localStorage.setItem(preferencesKey, JSON.stringify({ json: { uiScale: 1 } }));
            window.localStorage.setItem('wd:onboarding-completed', '1');
            window.localStorage.setItem('sourdaw-alpha-notice-dismissed', '{"json":true}');
            window.localStorage.setItem('wd:first-load-hint-shown', '1');
        },
        { preferencesKey: PREFERENCES_STORAGE_KEY }
    );
    await page.goto('/');
    const app = page.frameLocator('iframe[title="Sourdaw"]');
    const launch = app.getByLabel('Sourdaw — start a project');
    await expect(launch).toBeVisible({ timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS });
    await app.locator('#launch-new-project').click();
    await expect(launch).toHaveCount(0, { timeout: 30_000 });

    const addAudio = app.getByRole('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record' });
    await addAudio.click();
    await expect(addAudio).toBeHidden();
    await addMidiTrackFromPalette(page, app);
    await addMidiTrackFromPalette(page, app);

    for (const testId of ['toggle-browser', 'toggle-inspector']) {
        const toggle = app.getByTestId(testId);
        if ((await toggle.getAttribute('aria-pressed')) !== 'true') {
            await toggle.click();
        }
    }
    await expect(app.getByRole('complementary', { name: 'Browser panel' })).toBeVisible();
    await expect(app.getByRole('complementary', { name: 'Inspector panel' })).toBeVisible();
    await app.getByRole('button', { name: 'Toggle bottom dock', exact: true }).click();
    const mixer = app.getByRole('region', { name: 'Mixer panel', exact: true });
    await expect(mixer).toBeVisible();

    await setScaleTo125(page, app);
    await page.setViewportSize({ width: 1024, height: 768 });
    const frame = page.frames().find((candidate) => candidate.parentFrame() === page.mainFrame());
    assert(frame !== undefined, 'application iframe frame is missing after narrowing the browser');
    await expect.poll(() => frame.evaluate(() => [innerWidth, innerHeight])).toEqual([819, 614]);

    const headerControls = [
        { name: 'Show inserts', control: mixer.getByRole('button', { name: 'Show inserts', exact: true }) },
        { name: 'Show sends', control: mixer.getByRole('button', { name: 'Show sends', exact: true }) },
        {
            name: 'Show inputs and outputs',
            control: mixer.getByRole('button', { name: 'Show inputs and outputs', exact: true }),
        },
        { name: 'Add VCA track', control: mixer.getByTestId('mixer-add-vca') },
        { name: 'Channel width', control: mixer.getByTestId('mixer-channel-width') },
        { name: 'Save mixer snapshot', control: mixer.getByTestId('mixer-save-snapshot') },
        { name: 'AI Mix Health Analysis', control: mixer.getByTestId('mixer-ai-health') },
    ];
    for (const { name, control } of headerControls) {
        await expect(control).toBeVisible();
        await expectHeaderControlReachable(control, name);
    }

    const saveSnapshot = mixer.getByTestId('mixer-save-snapshot');
    const recallSnapshot = mixer.getByTestId('mixer-recall-snapshot');
    await expect(recallSnapshot).toBeDisabled();
    await saveSnapshot.click();
    await expect(recallSnapshot).toBeEnabled();
    await expectHeaderControlReachable(recallSnapshot, 'Recall mixer snapshot');

    const grid = mixer.getByRole('grid', { name: 'Mixer channels', exact: true });
    const viewport = grid.locator('xpath=ancestor::*[@data-radix-scroll-area-viewport][1]');
    await expect
        .poll(() => viewport.evaluate((element) => element.scrollWidth - element.clientWidth))
        .toBeGreaterThan(0);
    await expectMixerGridFitsViewport(viewport);
    const allHeaderControls = [...headerControls.map(({ control }) => control), recallSnapshot];
    await expectHeaderControlsShareOneRow(allHeaderControls);
    const viewportBox = await viewport.boundingBox();
    assert(viewportBox !== null, 'Mixer scroll viewport has no rendered geometry');
    await page.mouse.move(viewportBox.x + viewportBox.width / 2, viewportBox.y + viewportBox.height / 2);

    const horizontalScrollbar = mixer.locator('[data-slot="scroll-area-scrollbar"][data-orientation="horizontal"]');
    await expect(horizontalScrollbar).toHaveCount(1);
    const thumb = horizontalScrollbar.locator('[data-slot="scroll-area-thumb"]');
    await expect(thumb).toBeVisible();

    const before = await viewport.evaluate((element) => ({
        scrollTop: element.scrollTop,
        scrollLeft: element.scrollLeft,
    }));
    const trackBox = await horizontalScrollbar.boundingBox();
    const thumbBox = await thumb.boundingBox();
    assert(trackBox !== null, 'Mixer horizontal scrollbar has no rendered geometry');
    assert(thumbBox !== null, 'Mixer horizontal scrollbar thumb has no rendered geometry');
    await page.mouse.move(thumbBox.x + thumbBox.width / 2, thumbBox.y + thumbBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(trackBox.x + trackBox.width - thumbBox.width / 2, thumbBox.y + thumbBox.height / 2);
    await page.mouse.up();
    await expect.poll(() => viewport.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBe(before.scrollTop);

    const master = grid.getByRole('row', { name: 'Master channel', exact: true });
    const channelRows = grid.locator('[role="row"][aria-label$="channel"]:not([aria-label="Master channel"])');
    const channelMuteStates = await channelRows
        .getByRole('button', { name: 'Mute', exact: true })
        .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('data-active')));
    expect(channelMuteStates).toEqual(['false', 'false', 'false']);

    const masterMute = master.getByRole('button', { name: 'Mute', exact: true });
    const masterMuteBox = await masterMute.boundingBox();
    assert(masterMuteBox !== null, 'Master Mute control has no rendered geometry');
    const masterHit = await masterMute.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return hit === element || (hit !== null && element.contains(hit));
    });
    expect(masterHit).toBe(true);
    await page.mouse.click(masterMuteBox.x + masterMuteBox.width / 2, masterMuteBox.y + masterMuteBox.height / 2);
    await expect(master.getByRole('button', { name: 'Unmute', exact: true })).toHaveAttribute('data-active', 'true');
    await expect
        .poll(() =>
            channelRows
                .getByRole('button', { name: 'Mute', exact: true })
                .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('data-active')))
        )
        .toEqual(channelMuteStates);
});
