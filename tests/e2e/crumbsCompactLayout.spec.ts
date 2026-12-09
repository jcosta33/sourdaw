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

for (const height of [160, 120]) {
    for (const sampleState of ['empty', 'loaded']) {
        for (const scale of [1, 1.25]) {
            test(`keeps all modes under the pointer at the 320 × ${height} floor with the ${sampleState} sampler at ${scale * 100}%`, async ({
                page,
            }) => {
                await page.setViewportSize({ width: 400, height: 240 });
                const query = sampleState === 'empty' ? '?empty' : '';
                await page.goto(`/tests/e2e/crumbsCompactProbe.html${query}`);
                await page.locator('#root > div').evaluate(
                    (host, size) => {
                        Object.assign(host.style, { width: '320px', height: `${size.height}px`, zoom: size.scale });
                    },
                    { height, scale }
                );

                const panel = page.getByRole('region', { name: 'Crumbs controls' });
                const sampleLabel = sampleState === 'empty' ? 'Drop a sample to begin' : fileName;
                await expect(panel.getByText(sampleLabel, { exact: true })).toBeVisible();
                await expect(panel.getByRole('button', { name: 'Quick', pressed: true })).toBeVisible();

                const geometry = await panel.evaluate((element, names) => {
                    const rect = element.getBoundingClientRect();
                    const hitModes = Array.from(element.querySelectorAll('button')).flatMap((button) => {
                        const name = button.textContent?.trim();
                        if (!name || !names.includes(name)) {
                            return [];
                        }
                        const bounds = button.getBoundingClientRect();
                        const hit = document.elementFromPoint(
                            bounds.x + bounds.width / 2,
                            bounds.y + bounds.height / 2
                        );
                        return button.contains(hit) ? [name] : [];
                    });
                    return {
                        width: rect.width,
                        height: rect.height,
                        clientWidth: element.clientWidth,
                        scrollWidth: element.scrollWidth,
                        hitModes,
                    };
                }, modes);
                expect(geometry.width).toBe(320 * scale);
                expect(geometry.height).toBe(height * scale);
                expect(geometry.scrollWidth).toBe(geometry.clientWidth);
                expect(geometry.hitModes).toEqual(modes);

                const body = panel.getByRole('region', { name: 'Sampler controls and sample details' });
                await expect(panel.getByRole('status')).toBeInViewport({ ratio: 1 });
                const gain = body.getByRole('slider', { name: 'Gain' });
                await expect(gain).toBeInViewport({ ratio: 1 });
                const bodySize = await body.evaluate((element) => ({
                    clientWidth: element.clientWidth,
                    scrollWidth: element.scrollWidth,
                }));
                expect(bodySize.scrollWidth).toBe(bodySize.clientWidth);
                for (const mode of modes) {
                    await page.keyboard.press('Tab');
                    await expect(panel.getByRole('button', { name: mode, exact: true })).toBeFocused();
                }
                await page.keyboard.press('Tab');
                await expect(body).toBeFocused();

                for (const label of ['Cutoff', 'Reso', 'Gain', 'Tune', 'Pan', 'Atk', 'Hold', 'Dec', 'Sus', 'Rel']) {
                    await page.keyboard.press('Tab');
                    await expect(body.getByRole('slider', { name: label, exact: true })).toBeFocused();
                }
                await expect(body.getByRole('slider', { name: 'Rel' })).toBeInViewport({ ratio: 1 });
                expect(await body.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
                for (const mode of modes) {
                    await expect(panel.getByRole('button', { name: mode, exact: true })).toBeInViewport({ ratio: 1 });
                }
            });
        }
    }
}

for (const sampleState of ['empty', 'loaded']) {
    test(`aligns the wide sampler's control, waveform, and sample cards when ${sampleState}`, async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 600 });
        const query = sampleState === 'empty' ? '?empty' : '';
        await page.goto(`/tests/e2e/crumbsCompactProbe.html${query}`);

        const panel = page.getByRole('region', { name: 'Crumbs controls' });
        const controls = panel.getByRole('region', { name: 'Controls', exact: true });
        const waveform = panel.getByRole('region', { name: 'Waveform' });
        const sample = panel.getByRole('region', { name: 'Sample', exact: true });
        await expect(sample.getByText(sampleState === 'empty' ? 'Drop a sample to begin' : fileName)).toBeVisible();

        const [controlBox, waveformBox, sampleBox] = await Promise.all([
            controls.boundingBox(),
            waveform.boundingBox(),
            sample.boundingBox(),
        ]);
        if (!controlBox || !waveformBox || !sampleBox) {
            throw new Error('Sampler card missing');
        }
        expect(controlBox.x).toBeLessThan(waveformBox.x);
        expect(waveformBox.x).toBeLessThan(sampleBox.x);
        expect(waveformBox.y).toBe(controlBox.y);
        expect(sampleBox.y).toBe(controlBox.y);
        expect(waveformBox.y + waveformBox.height).toBe(controlBox.y + controlBox.height);
        expect(sampleBox.y + sampleBox.height).toBe(controlBox.y + controlBox.height);
    });
}
