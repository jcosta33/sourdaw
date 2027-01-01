import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test('keeps the Vibrato row readable and reachable as Levain is resized', async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await setupWorkspace(page);
    await launch_new_project(page);
    const browser = page.getByRole('complementary', { name: 'Browser panel' });
    await browser.getByRole('tab', { name: 'Instruments', exact: true }).click();
    await browser.getByRole('button', { name: /^Levain/ }).click();
    await expect(page.getByRole('button', { name: 'Close Levain' })).toBeVisible({ timeout: 30_000 });

    await page
        .getByRole('dialog', { name: 'Levain', exact: true })
        .getByRole('tab', { name: 'Playing', exact: true })
        .click();

    const editor = page.getByRole('region', { name: 'Levain editor' });
    const section = editor.getByRole('region', { name: 'Vibrato', exact: true });
    const chart = section.getByRole('img', { name: /Pitch of one held note/ });
    const wide = await editor.evaluate((el) => ({
        width: el.getBoundingClientRect().width,
        height: el.getBoundingClientRect().height,
    }));
    expect(await chart.evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThan(320);
    expect(await section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    for (const dimension of ['width', 'height']) {
        const handle = page
            .getByRole('dialog', { name: 'Levain', exact: true })
            .getByRole('separator', { name: `Resize Levain ${dimension}` });
        await handle.focus();
        await page.keyboard.press('Home');
    }
    const compact = await editor.evaluate((el) => ({
        width: el.getBoundingClientRect().width,
        height: el.getBoundingClientRect().height,
    }));
    expect(compact.width).toBeLessThan(wide.width);
    expect(compact.height).toBeLessThan(wide.height);
    expect(await section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    const onset = section.getByRole('slider', { name: 'Fade-in, vibrato onset delay' });
    await onset.focus();
    await expect(onset).toBeFocused();
    await expect(onset).toBeInViewport({ ratio: 0.9 });
    const before = Number(await onset.getAttribute('aria-valuenow'));
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => Number(await onset.getAttribute('aria-valuenow'))).toBeCloseTo(before + 0.01);
});
