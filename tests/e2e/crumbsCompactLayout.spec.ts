import { expect, test } from './e2eTest';

const fileName = `${'W'.repeat(96)}.wav`;
const modes = ['Quick', 'Drum', 'Slice', 'Warp', 'Record'];

for (const viewport of [
    { name: 'default', width: 1440, height: 900, panelWidth: 1200 },
    { name: 'compact', width: 720, height: 600, panelWidth: 720 },
    { name: 'wide and short', width: 1440, height: 600, panelWidth: 1200 },
]) {
    test(`keeps the sample and mode controls within the ${viewport.name} panel`, async ({ page }) => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.goto('/tests/e2e/crumbsCompactProbe.html');

        const panel = page.getByRole('region', { name: 'Crumbs controls' });
        const filename = panel.getByText(fileName, { exact: true });
        await expect(filename).toBeVisible();
        for (const mode of modes) {
            await expect(panel.getByRole('button', { name: mode, exact: true })).toBeVisible();
        }

        const geometry = await panel.evaluate((element, name) => {
            const label = Array.from(element.querySelectorAll('div')).find((item) => item.textContent === name);
            if (!label) {
                throw new Error('Sample filename missing');
            }
            return {
                panelWidth: element.clientWidth,
                panelOuterWidth: element.getBoundingClientRect().width,
                panelHeight: element.getBoundingClientRect().height,
                panelScrollWidth: element.scrollWidth,
                panelScrollLeft: element.scrollLeft,
                labelWidth: label.clientWidth,
                labelScrollWidth: label.scrollWidth,
            };
        }, fileName);
        console.log(`${viewport.name}: ${JSON.stringify(geometry)}`);
        expect(geometry.panelOuterWidth).toBe(viewport.panelWidth);
        expect(geometry.panelHeight).toBe(viewport.height);
        expect(geometry.panelScrollLeft).toBe(0);
        expect(geometry.panelScrollWidth).toBeLessThanOrEqual(geometry.panelWidth);
        expect(geometry.labelScrollWidth).toBeLessThanOrEqual(geometry.labelWidth);

        for (const mode of modes) {
            const button = panel.getByRole('button', { name: mode, exact: true });
            await button.scrollIntoViewIfNeeded();
            const bounds = await button.evaluate((element) => {
                const panelElement = element.closest('[aria-label="Crumbs controls"]');
                if (!panelElement) {
                    throw new Error('Crumbs controls missing');
                }
                const buttonRect = element.getBoundingClientRect();
                const panelRect = panelElement.getBoundingClientRect();
                const hit = document.elementFromPoint(
                    buttonRect.x + buttonRect.width / 2,
                    buttonRect.y + buttonRect.height / 2
                );
                return {
                    left: buttonRect.left,
                    right: buttonRect.right,
                    panelLeft: panelRect.left,
                    panelRight: panelRect.right,
                    scrollLeft: panelElement.scrollLeft,
                    hit: hit === element || element.contains(hit),
                };
            });
            expect(bounds.scrollLeft).toBe(0);
            expect(bounds.left).toBeGreaterThanOrEqual(bounds.panelLeft);
            expect(bounds.right).toBeLessThanOrEqual(bounds.panelRight);
            expect(bounds.hit).toBe(true);
        }
    });
}
