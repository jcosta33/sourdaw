import { expect, test } from './e2eTest';

const fileName = `${'W'.repeat(96)}.wav`;
const modes = ['Quick', 'Drum', 'Slice', 'Warp', 'Record'];
const knobsInTabOrder = [
    'Tune',
    'Voices',
    'Detune',
    'Spread',
    'Attack',
    'Hold',
    'Decay',
    'Sustain',
    'Release',
    'Cutoff',
    'Resonance',
    'Gain',
    'Pan',
];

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
        await expect(filename).toHaveAttribute('title', fileName);
        for (const mode of modes) {
            await expect(panel.getByRole('tab', { name: mode, exact: true })).toBeVisible();
        }

        const geometry = await panel.evaluate((element, name) => {
            const label = element.querySelector<HTMLElement>(`[title="${name}"]`);
            const box = label?.parentElement;
            if (!label || !box) {
                throw new Error('Sample filename missing');
            }
            return {
                panelWidth: element.clientWidth,
                panelOuterWidth: element.getBoundingClientRect().width,
                panelHeight: element.getBoundingClientRect().height,
                panelRight: element.getBoundingClientRect().right,
                panelScrollWidth: element.scrollWidth,
                panelScrollLeft: element.scrollLeft,
                boxWidth: box.getBoundingClientRect().width,
                boxHeight: box.getBoundingClientRect().height,
                boxRight: box.getBoundingClientRect().right,
                labelWidth: label.clientWidth,
                labelScrollWidth: label.scrollWidth,
            };
        }, fileName);
        console.log(`${viewport.name}: ${JSON.stringify(geometry)}`);
        expect(geometry.panelOuterWidth).toBe(viewport.panelWidth);
        expect(geometry.panelHeight).toBe(viewport.height);
        expect(geometry.panelScrollLeft).toBe(0);
        expect(geometry.panelScrollWidth).toBeLessThanOrEqual(geometry.panelWidth);
        expect(geometry.boxWidth).toBe(214);
        expect(geometry.boxHeight).toBe(28);
        expect(geometry.boxRight).toBeLessThanOrEqual(geometry.panelRight);
        // The box keeps its size and cuts a long name short.
        expect(geometry.labelScrollWidth).toBeGreaterThan(geometry.labelWidth);

        for (const mode of modes) {
            const tab = panel.getByRole('tab', { name: mode, exact: true });
            await tab.scrollIntoViewIfNeeded();
            const bounds = await tab.evaluate((element) => {
                const panelElement = element.closest('[aria-label="Crumbs controls"]');
                if (!panelElement) {
                    throw new Error('Crumbs controls missing');
                }
                const tabRect = element.getBoundingClientRect();
                const panelRect = panelElement.getBoundingClientRect();
                const hit = document.elementFromPoint(tabRect.x + tabRect.width / 2, tabRect.y + tabRect.height / 2);
                return {
                    left: tabRect.left,
                    right: tabRect.right,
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
                const sampleName = sampleState === 'empty' ? 'No sample' : fileName;
                await expect(panel.getByText(sampleName, { exact: true })).toBeVisible();
                await expect(panel.getByRole('tab', { name: 'Quick', selected: true })).toBeVisible();

                const geometry = await panel.evaluate((element, names) => {
                    const rect = element.getBoundingClientRect();
                    const hitModes = Array.from(element.querySelectorAll('button')).flatMap((button) => {
                        const name = button.textContent.trim();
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
                const bodySize = await body.evaluate((element) => ({
                    clientWidth: element.clientWidth,
                    scrollWidth: element.scrollWidth,
                }));
                expect(bodySize.scrollWidth).toBe(bodySize.clientWidth);

                // The mode tabs are one tab stop, and the arrow keys move between them.
                await page.keyboard.press('Tab');
                await expect(panel.getByRole('tab', { name: 'Quick', exact: true })).toBeFocused();
                for (const mode of modes.slice(1)) {
                    await page.keyboard.press('ArrowRight');
                    await expect(panel.getByRole('tab', { name: mode, exact: true })).toBeFocused();
                }
                await page.keyboard.press('Tab');
                await expect(body).toBeFocused();

                for (const label of knobsInTabOrder) {
                    await page.keyboard.press('Tab');
                    const knob = body.getByRole('slider', { name: label, exact: true });
                    await expect(knob).toBeFocused();
                    await expect(knob).toBeInViewport();
                }
                expect(await body.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
                const status = panel.getByRole('status');
                await status.scrollIntoViewIfNeeded();
                await expect(status).toBeInViewport({ ratio: 1 });
                for (const mode of modes) {
                    await expect(panel.getByRole('tab', { name: mode, exact: true })).toBeInViewport({ ratio: 1 });
                }
            });
        }
    }
}

for (const sampleState of ['empty', 'loaded']) {
    test(`sets the knob groups on one row above the key row and the sample screen when ${sampleState}`, async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1440, height: 600 });
        const query = sampleState === 'empty' ? '?empty' : '';
        await page.goto(`/tests/e2e/crumbsCompactProbe.html${query}`);

        const panel = page.getByRole('region', { name: 'Crumbs controls' });
        const groups = ['Pitch and stack', 'Envelope', 'Filter', 'Output'].map((name) =>
            panel.getByRole('region', { name, exact: true })
        );
        const screenBed = panel.getByRole('group', { name: 'Status' }).locator('..');
        const keyRow = panel.getByRole('button', { name: 'Detect loop points' }).locator('..');
        const facts = panel.getByRole('tabpanel').locator('dl');
        await expect(facts).toContainText(sampleState === 'empty' ? 'Length—' : 'Length1.00 s');
        await expect(screenBed.getByText('Drop a sample to begin', { exact: true })).toHaveCount(
            sampleState === 'empty' ? 1 : 0
        );

        const firstGroup = panel.getByRole('region', { name: 'Pitch and stack', exact: true });
        const strip = await firstGroup.locator('..').boundingBox();
        expect(strip?.height).toBe(169);
        const groupBoxes = await Promise.all(groups.map((group) => group.boundingBox()));
        expect(groupBoxes.map((box) => box?.y)).toEqual(Array(4).fill(groupBoxes[0]?.y));
        expect(groupBoxes.map((box) => box?.height)).toEqual(Array(4).fill(141));
        const dividers = panel.locator('[data-slot="group-divider"]');
        await expect(dividers).toHaveCount(3);
        for (const divider of await dividers.all()) {
            await expect(divider).toBeVisible();
        }

        const [screenBox, keyRowBox, factsBox] = await Promise.all([
            screenBed.boundingBox(),
            keyRow.boundingBox(),
            facts.boundingBox(),
        ]);
        if (!screenBox || !keyRowBox || !factsBox) {
            throw new Error('Key row or sample screen missing');
        }
        expect(keyRowBox.height).toBe(28);
        expect(screenBox.height).toBe(373);
        expect(screenBox.y).toBe(keyRowBox.y + keyRowBox.height + 12);
        expect(screenBox.x).toBe(keyRowBox.x);
        // The facts share the keys' row and end where the screen ends.
        expect(factsBox.x + factsBox.width).toBe(screenBox.x + screenBox.width);
        expect(factsBox.y).toBeGreaterThanOrEqual(keyRowBox.y);
        expect(factsBox.y + factsBox.height).toBeLessThanOrEqual(keyRowBox.y + keyRowBox.height);

        await page.setViewportSize({ width: 720, height: 600 });
        for (const divider of await dividers.all()) {
            await expect(divider).toBeHidden();
        }
    });
}
