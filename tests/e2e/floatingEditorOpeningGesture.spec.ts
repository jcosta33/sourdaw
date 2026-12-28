import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test('repeated Inspector opener click leaves overlapping editor control untouched', async ({ page }) => {
    await setupWorkspace(page);
    await launch_new_project(page);

    await page.locator('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record or import' }).click();

    const inspector = page.getByRole('complementary', { name: 'Inspector panel', exact: true });
    await inspector.getByLabel('Add device').click();
    await page.getByRole('menuitem', { name: /Grinder/i }).click();

    const opener = inspector.getByText('Grinder', { exact: true });
    await expect(opener).toBeVisible();
    const openerBounds = await opener.boundingBox();
    if (openerBounds === null) {
        throw new Error('Grinder opener has no bounds');
    }
    const x = Math.floor(openerBounds.x + openerBounds.width / 2);
    const y = Math.floor(openerBounds.y + openerBounds.height / 2);
    const closePanel = page.getByRole('button', { name: 'Close Grinder', exact: true });

    // Guarantee the overlap on the stock layout without substituting a control or event handler.
    const closeOverlap = await page.addStyleTag({
        content: `[data-device-editor] button[aria-label="Close Grinder"] {
            position: fixed;
            left: ${x - 10}px;
            top: ${y - 10}px;
            width: 24px;
            height: 24px;
        }`,
    });

    await expect(closePanel).toHaveCount(0);
    await page.mouse.move(x, y);
    await page.mouse.down({ clickCount: 1 });
    await page.mouse.up({ clickCount: 1 });
    await expect(closePanel).toBeVisible();
    await expect
        .poll(() =>
            closePanel.evaluate((button, point) => button.contains(document.elementFromPoint(point.x, point.y)), {
                x,
                y,
            })
        )
        .toBe(true);

    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await expect(closePanel, 'the opener click pair must leave the editor open').toBeVisible();

    await page.mouse.move(x + 8, y + 8);
    await page.mouse.down({ clickCount: 1 });
    await page.mouse.up({ clickCount: 1 });
    await expect(closePanel, 'a newly aimed click must close the editor').toHaveCount(0);

    // Alt+pointerdown resets this real rotary control before click, so a click-only
    // shield would still let the same-point press overwrite the keyboard edit.
    await closeOverlap.evaluate((style) => {
        style.parentNode?.removeChild(style);
    });
    await page.addStyleTag({
        content: `[data-device-editor] [role="slider"][aria-label="Gain"] {
            position: fixed;
            left: ${x - 10}px;
            top: ${y - 10}px;
            width: 50px;
            height: 50px;
            z-index: 1;
        }`,
    });
    await page.mouse.move(x, y);
    await page.mouse.down({ clickCount: 1 });
    await page.mouse.up({ clickCount: 1 });
    const gain = page.getByRole('slider', { name: 'Gain', exact: true });
    await expect(gain).toHaveAttribute('aria-valuenow', '5');
    await gain.press('ArrowUp');
    await expect(gain).toHaveAttribute('aria-valuenow', '5.1');
    await expect
        .poll(() =>
            gain.evaluate((slider, point) => slider.contains(document.elementFromPoint(point.x, point.y)), { x, y })
        )
        .toBe(true);

    await page.keyboard.down('Alt');
    await page.mouse.down({ clickCount: 2 });
    await expect(gain, 'the repeated press must not reset Gain').toHaveAttribute('aria-valuenow', '5.1');
    await page.mouse.move(x + 2, y);
    await page.mouse.up({ clickCount: 2 });
    await expect(gain, 'drift during the blocked press must not restore its activation').toHaveAttribute(
        'aria-valuenow',
        '5.1'
    );
    await page.mouse.down({ clickCount: 1 });
    await expect(gain, 'a newly aimed press must reset Gain').toHaveAttribute('aria-valuenow', '5');
    await page.mouse.up({ clickCount: 1 });
    await page.keyboard.up('Alt');
});
