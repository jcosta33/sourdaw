import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { open_inspector_row } from './helpers/inspectorRows';

test('track templates restore the MIDI effects added in the inspector', async ({ page }) => {
    await setupWorkspace(page);
    await launch_new_project(page);
    await page.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' }).click();
    const rows = page
        .getByRole('grid', { name: /Track list/i })
        .first()
        .getByRole('row');
    const source = rows.first();
    await source.click();
    await source.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
    const rename = page.getByRole('textbox', { name: 'Rename Track' });
    await rename.fill('MIDI FX Template');
    await rename.press('Enter');
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await open_inspector_row(page, 'MIDI Effects');
    await inspector.getByRole('button', { name: '+ ARP' }).click();
    await inspector.getByRole('button', { name: '+ VEL' }).click();
    await inspector.getByRole('button', { name: '+ PROB' }).click();
    await expect(inspector.getByLabel('Arpeggiator 1 rate')).toBeVisible();
    await expect(inspector.getByLabel('Velocity 2 scale')).toBeVisible();
    await expect(inspector.getByLabel('Probability 3 chance')).toBeVisible();
    const mode = inspector.locator('select').filter({ has: page.getByRole('option', { name: 'Down', exact: true }) });
    await mode.selectOption('1');
    await expect(mode).toHaveValue('1');
    await source.click({ button: 'right' });
    await page.getByText('Save as Template', { exact: true }).click();
    await expect
        .poll(() => page.evaluate(() => localStorage.getItem('sourdaw:track-templates')))
        .toContain('MIDI FX Template');
    await mode.selectOption('2');
    await expect(mode).toHaveValue('2');
    const initialCount = await rows.count();
    expect(initialCount).toBeGreaterThan(0);
    const matchingRows = rows.filter({ hasText: 'MIDI FX Template' });
    await expect(matchingRows).toHaveCount(1);
    const addTrack = page.getByTestId('add-track-button').getByRole('button');
    await addTrack.focus();
    await addTrack.press('Enter');
    await page.getByRole('menuitem', { name: 'MIDI FX Template', exact: true }).click();
    await expect(rows).toHaveCount(initialCount + 1);
    await expect(matchingRows).toHaveCount(2);
    await matchingRows.last().locator('[data-track-name]').click();
    await expect(matchingRows.last()).toHaveAttribute('aria-selected', 'true');
    await expect(matchingRows.first()).toHaveAttribute('aria-selected', 'false');
    await open_inspector_row(page, 'MIDI Effects');
    await expect(inspector.getByLabel('Arpeggiator 1 rate')).toBeVisible();
    await expect(inspector.getByLabel('Velocity 2 scale')).toBeVisible();
    await expect(inspector.getByLabel('Probability 3 chance')).toBeVisible();
    await expect(mode).toHaveValue('1');
    await matchingRows.first().locator('[data-track-name]').click();
    await expect(matchingRows.first()).toHaveAttribute('aria-selected', 'true');
    await expect(matchingRows.last()).toHaveAttribute('aria-selected', 'false');
    await open_inspector_row(page, 'MIDI Effects');
    await expect(mode).toHaveValue('2');
});
