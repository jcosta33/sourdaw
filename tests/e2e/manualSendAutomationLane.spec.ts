import { type Locator, type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const SEND_POSITION = '63';
// The send's typed field reads decibels, and this level sits at that slider position.
const SEND_LEVEL_DB = '-22.2';

async function openInspector(page: Page): Promise<Locator> {
    const toggle = page.getByRole('button', { name: 'Toggle inspector', exact: true });
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') {
        await toggle.click();
    }
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await expect(inspector).toBeVisible();
    return inspector;
}

async function expectSendPreserved(inspector: Locator): Promise<void> {
    await expect(inspector.getByRole('slider', { name: 'Send to Bus 1', exact: true })).toHaveAttribute(
        'aria-valuenow',
        SEND_POSITION
    );
    await expect(inspector.getByRole('button', { name: 'Toggle send to Bus 1 post-fader', exact: true })).toHaveText(
        'Pre'
    );
}

test('manual send lane picker, point editing, and history preserve the assigned send', async ({ page }) => {
    test.setTimeout(120000);
    await setupWorkspace(page);
    await launch_new_project(page);

    await page.keyboard.press(`${MOD}+k`);
    await page.getByTestId('command-palette-input').fill('Add Audio Track');
    await page.locator('#command-palette-option-add-audio-track').click();
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(1);
    await tracks.getByText('Audio 1', { exact: true }).click();
    const inspector = await openInspector(page);
    await inspector.getByRole('button', { name: 'Create Bus', exact: true }).click();
    await expect(tracks.getByRole('row')).toHaveCount(2);
    await expect(tracks.getByText('Bus 1', { exact: true })).toBeVisible();
    await tracks.getByText('Audio 1', { exact: true }).click();

    await inspector.getByRole('button', { name: 'Add send', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Bus 1', exact: true }).click();
    const send = inspector.getByRole('slider', { name: 'Send to Bus 1', exact: true });
    await expect(send).toBeFocused();
    await expect(send).toHaveAttribute('aria-valuenow', '0');
    await send.dblclick();
    await send.getByRole('textbox').fill(SEND_LEVEL_DB);
    await send.getByRole('textbox').press('Enter');
    await expect(send.getByRole('textbox')).toHaveCount(0);
    await expect(send).toHaveAttribute('aria-valuenow', SEND_POSITION);
    const post = inspector.getByRole('button', { name: 'Toggle send to Bus 1 pre-fader', exact: true });
    await expect(post).toHaveText('Post');
    await post.click();
    await expectSendPreserved(inspector);
    await tracks.getByText('Bus 1', { exact: true }).click();
    await tracks.getByText('Audio 1', { exact: true }).click();
    await expectSendPreserved(inspector);

    const dock = page.getByRole('button', { name: 'Toggle bottom dock', exact: true });
    if ((await dock.getAttribute('aria-pressed')) !== 'true') {
        await dock.click();
    }
    const tab = page.getByRole('tablist', { name: 'Bottom dock' }).getByRole('tab', {
        name: 'Automation',
        exact: true,
    });
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    const panel = page.getByRole('tabpanel', { name: 'Automation', exact: true });
    const empty = panel.locator('.daw-empty-state-surface').filter({
        has: page.getByText('No automation lanes yet', { exact: true }),
    });
    await empty.getByRole('button', { name: 'Add Lane', exact: true }).click();
    const menu = panel.getByRole('menu');
    await expect(menu).toBeVisible();
    await menu.getByRole('button', { name: 'Send: Bus 1', exact: true }).click();
    await expect(menu).toHaveCount(0);

    const lane = panel.getByRole('group', { name: 'Send: Bus 1 automation lane', exact: true });
    await expect(lane).toBeVisible();
    await expect(lane.getByText('Send: Bus 1', { exact: true })).toBeVisible();
    const addLane = panel.getByRole('button', { name: 'Add Lane', exact: true });
    await addLane.click();
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('button', { name: 'Volume', exact: true })).toBeVisible();
    await expect(menu.getByRole('button', { name: 'Send: Bus 1', exact: true })).toHaveCount(0);
    await addLane.press('Escape');
    await expect(menu).toHaveCount(0);
    await expectSendPreserved(inspector);

    await page.getByRole('radio', { name: 'Draw (D/B)', exact: true }).click();
    await expect(lane.getByText('DRAW', { exact: true })).toBeVisible();
    const graph = lane.locator(':scope > svg');
    const points = graph.locator('[data-auto-point]');
    await expect(points).toHaveCount(0);
    const box = await graph.boundingBox();
    if (!box) {
        throw new Error('Send automation graph has no bounding box');
    }
    await graph.click({ position: { x: box.width * 0.5, y: box.height * 0.65 } });
    await expect(points).toHaveCount(1);
    await expectSendPreserved(inspector);

    const point = points.locator('circle').first();
    const x = await point.getAttribute('cx');
    const y = await point.getAttribute('cy');
    if (x === null || y === null) {
        throw new Error('Drawn send automation point has no coordinates');
    }
    await point.dblclick();
    await expect(points).toHaveCount(0);
    await expectSendPreserved(inspector);
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await expect(undo).toBeEnabled();
    await undo.click();
    await expect(points).toHaveCount(1);
    await expect(point).toBeVisible();
    await expect(point).toHaveAttribute('cx', x);
    await expect(point).toHaveAttribute('cy', y);
    await expectSendPreserved(inspector);
    const redo = page.getByRole('button', { name: 'Redo', exact: true });
    await expect(redo).toBeEnabled();
    await redo.click();
    await expect(points).toHaveCount(0);
    await expectSendPreserved(inspector);
});
