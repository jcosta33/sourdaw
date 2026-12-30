import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

test.describe('Mixer & Routing', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        // Add a track using the empty state button to have a channel strip
        const emptyStateAudioButton = page.locator('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record' });
        await emptyStateAudioButton.waitFor({ state: 'visible' });
        await emptyStateAudioButton.click();

        // Wait for the track to appear
        const trackList = page.getByRole('grid', { name: /Track list/i }).first();
        const newTrackRow = trackList.getByRole('row').filter({ hasText: /Audio/i }).first();
        await newTrackRow.waitFor({ state: 'visible' });

        // Open the mixer using the UI button to avoid triggering AI parsing
        await page.getByLabel('Toggle bottom dock').click();

        // Wait for Mixer panel to render
        const mixerPanel = page.getByRole('region', { name: 'Mixer panel' });
        await expect(mixerPanel).toBeVisible();
    });

    test('keeps Master at the right edge when the channels do not fill the mixer', async ({ page }) => {
        const mixer = page.getByRole('region', { name: 'Mixer panel', exact: true });
        const grid = mixer.getByRole('grid', { name: /^Mixer channels, \d+ channels$/ });
        const master = grid.getByRole('row', { name: 'Master channel', exact: true });
        const channel = grid.getByRole('row', { name: /Audio 1 channel/i });
        const viewport = grid.locator('xpath=ancestor::*[@data-radix-scroll-area-viewport][1]');
        await expect(grid).toBeVisible();
        await expect(viewport).toBeVisible();
        await expect(channel).toBeVisible();
        await expect(master).toBeVisible();

        const readGeometry = () =>
            viewport.evaluate((element) => {
                const row = element.querySelector('[role="grid"][aria-label^="Mixer channels"]');
                const masterRow = element.querySelector('[data-testid="channel-master"]');
                if (!row || !masterRow) {
                    throw new Error('Mixer geometry is unavailable');
                }
                const viewportBounds = element.getBoundingClientRect();
                const rowBounds = row.getBoundingClientRect();
                const masterBounds = masterRow.getBoundingClientRect();
                const contentRight = viewportBounds.left + element.clientLeft + element.clientWidth;
                return {
                    horizontalOverflow: element.scrollWidth - element.clientWidth,
                    masterWidth: masterBounds.width,
                    masterRightGap: contentRight - masterBounds.right,
                    rowRightGap: rowBounds.right - masterBounds.right,
                };
            });

        await expect.poll(async () => (await readGeometry()).horizontalOverflow).toBe(0);
        await expect.poll(async () => Math.abs((await readGeometry()).masterRightGap)).toBeLessThanOrEqual(1);
        await expect.poll(async () => Math.abs((await readGeometry()).rowRightGap)).toBeLessThanOrEqual(1);
        const finalGeometry = await readGeometry();
        expect(finalGeometry.masterWidth).toBe(96);
    });

    test('keeps Master at the right edge throughout horizontal channel scrolling', async ({ page }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1024, height: 900 });
        const mixer = page.getByRole('region', { name: 'Mixer panel', exact: true });
        const grid = mixer.getByRole('grid', { name: /^Mixer channels, \d+ channels$/ });
        const vcaRows = grid.locator('[role="row"][aria-label$="VCA channel"]');
        for (let count = 1; count <= 12; count += 1) {
            await page.getByRole('button', { name: 'Mixer options' }).click();
            await page.getByTestId('mixer-add-vca').click();
            await expect(vcaRows).toHaveCount(count);
        }

        const viewport = grid.locator('xpath=ancestor::*[@data-radix-scroll-area-viewport][1]');
        await expect(viewport).toBeVisible();
        const readGeometry = () =>
            viewport.evaluate((element) => {
                const master = element.querySelector('[data-testid="channel-master"]');
                const channel = element.querySelector('[role="row"][aria-label="Audio 1 channel"]');
                if (!master || !channel) {
                    throw new Error('Mixer scrolling geometry is unavailable');
                }
                const viewportBounds = element.getBoundingClientRect();
                const contentLeft = viewportBounds.left + element.clientLeft;
                const contentRight = contentLeft + element.clientWidth;
                const masterBounds = master.getBoundingClientRect();
                return {
                    scrollLeft: element.scrollLeft,
                    maximumScroll: element.scrollWidth - element.clientWidth,
                    channelLeft: channel.getBoundingClientRect().left - contentLeft,
                    masterWidth: masterBounds.width,
                    masterRightGap: contentRight - masterBounds.right,
                };
            });

        await expect.poll(async () => (await readGeometry()).maximumScroll).toBeGreaterThan(8);
        await viewport.evaluate((element) => {
            element.scrollLeft = 0;
        });
        await expect.poll(async () => (await readGeometry()).scrollLeft).toBe(0);
        const initialGeometry = await readGeometry();

        for (const fraction of [0, 0.5, 1, 0]) {
            const target = await viewport.evaluate((element, scrollFraction) => {
                const offset = (element.scrollWidth - element.clientWidth) * scrollFraction;
                element.scrollLeft = offset;
                return offset;
            }, fraction);
            await expect.poll(async () => Math.abs((await readGeometry()).scrollLeft - target)).toBeLessThanOrEqual(1);
            await expect.poll(async () => Math.abs((await readGeometry()).masterRightGap)).toBeLessThanOrEqual(1);

            const geometry = await readGeometry();
            const channelMovementError = geometry.channelLeft - initialGeometry.channelLeft + geometry.scrollLeft;
            expect(geometry.masterWidth).toBe(96);
            expect(Math.abs(channelMovementError)).toBeLessThanOrEqual(1);
            if (fraction === 0.5) {
                expect(geometry.scrollLeft).toBeGreaterThan(1);
                expect(geometry.scrollLeft).toBeLessThan(geometry.maximumScroll - 1);
            }
        }
    });

    test('Can toggle mute and solo on a channel strip', async ({ page }) => {
        // Find the channel strip for the audio track
        const channelStrip = page.getByRole('row', { name: /Audio 1 channel/i });
        await expect(channelStrip).toBeVisible();

        // Find and click the Mute button
        const muteButton = channelStrip.getByRole('button', { name: 'Mute' });
        await expect(muteButton).toBeVisible();
        await muteButton.click();

        // Assert Mute changes state (now aria-label should be 'Unmute')
        const unmuteButton = channelStrip.getByRole('button', { name: 'Unmute' });
        await expect(unmuteButton).toBeVisible();

        // Find and click the Solo button
        const soloButton = channelStrip.getByRole('button', { name: 'Solo' });
        await expect(soloButton).toBeVisible();
        await soloButton.click();

        // Assert Solo changes state
        const unsoloButton = channelStrip.getByRole('button', { name: 'Unsolo' });
        await expect(unsoloButton).toBeVisible();
    });

    test('Can open the output routing menu', async ({ page }) => {
        const channelStrip = page.getByRole('row', { name: /Audio 1 channel/i });
        await expect(channelStrip).toBeVisible();

        await page.getByRole('button', { name: 'Mixer options' }).click();
        await page.getByRole('menuitemcheckbox', { name: 'Inputs and Outputs' }).click();
        await page.keyboard.press('Escape');

        // The IO section has a button for Output routing. It displays 'Master' by default.
        const outputButton = channelStrip.getByRole('button', { name: /Master/i }).first();
        await expect(outputButton).toBeVisible();
        await outputButton.click();

        // The routing popup should appear with a menu role
        const routingMenu = page.getByRole('menu', { name: /Output routing/i });
        await expect(routingMenu).toBeVisible();

        // Assert that 'Master' is an option
        const masterOption = routingMenu.getByRole('menuitemradio', { name: /Master/i });
        await expect(masterOption).toBeVisible();
    });
});

test.describe('Mixer default window capacity', () => {
    test('keeps eight channel strips fully visible in the default mixer at 1440px', async ({ page }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await page.locator('#launch-demo-project').click();
        await page.getByRole('button', { name: /Concrete Pulse/i }).click();
        await wait_for_workspace_ready(page);

        await expect(page.getByRole('complementary', { name: 'Browser panel' })).toBeVisible();
        await expect(page.getByRole('complementary', { name: 'Inspector panel' })).toBeVisible();
        await page.getByTestId('toggle-bottom-dock').click();

        const mixer = page.getByRole('region', { name: 'Mixer panel', exact: true });
        await expect(mixer).toBeVisible();
        await page.getByRole('button', { name: 'Mixer options' }).click();
        await expect(page.getByRole('menuitemradio', { name: 'Normal', exact: true })).toBeChecked();
        await page.keyboard.press('Escape');
        const grid = mixer.getByRole('grid', { name: /^Mixer channels, \d+ channels$/ });
        await expect(grid).toBeVisible();
        const viewport = grid.locator('xpath=ancestor::*[@data-radix-scroll-area-viewport][1]');
        await expect(viewport).toBeVisible();
        await expect.poll(() => viewport.evaluate((element) => element.scrollLeft)).toBe(0);

        await expect
            .poll(() =>
                viewport.evaluate((element) => {
                    const bounds = element.getBoundingClientRect();
                    const visibleLeft = bounds.left + element.clientLeft;
                    const visibleTop = bounds.top + element.clientTop;
                    const visibleRight = visibleLeft + element.clientWidth;
                    const visibleBottom = visibleTop + element.clientHeight;
                    const channelRows = Array.from(
                        element.querySelectorAll('[role="row"][aria-label$="channel"]')
                    ).filter((row) => row.getAttribute('aria-label') !== 'Master channel');
                    return channelRows.filter((row) => {
                        const rect = row.getBoundingClientRect();
                        const name = row.querySelector('.mixer-strip-name');
                        if (!name) {
                            return false;
                        }

                        const nameRect = name.getBoundingClientRect();
                        return (
                            rect.width > 0 &&
                            rect.height > 0 &&
                            rect.left >= visibleLeft - 0.5 &&
                            rect.right <= visibleRight + 0.5 &&
                            rect.top >= visibleTop - 0.5 &&
                            rect.bottom <= visibleBottom + 0.5 &&
                            nameRect.width > 0 &&
                            nameRect.height > 0 &&
                            nameRect.top >= visibleTop - 0.5 &&
                            nameRect.bottom <= visibleBottom + 0.5
                        );
                    }).length;
                })
            )
            .toBeGreaterThanOrEqual(8);
    });

    test('keeps at least eight VCA strips fully visible in the default mixer at 1440px', async ({ page }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.getByTestId('toggle-bottom-dock').click();

        const mixer = page.getByRole('region', { name: 'Mixer panel', exact: true });
        await expect(mixer).toBeVisible();
        const grid = mixer.getByRole('grid', { name: /^Mixer channels, \d+ channels$/ });
        await expect(grid).toBeVisible();

        const vcaRows = grid.locator('[role="row"][aria-label$="VCA channel"]');
        for (let count = 1; count <= 9; count += 1) {
            await page.getByRole('button', { name: 'Mixer options' }).click();
            await page.getByTestId('mixer-add-vca').click();
            await expect(vcaRows).toHaveCount(count);
        }

        const viewport = grid.locator('xpath=ancestor::*[@data-radix-scroll-area-viewport][1]');
        await expect(viewport).toBeVisible();
        await expect
            .poll(() =>
                viewport.evaluate((element) => {
                    const bounds = element.getBoundingClientRect();
                    const visibleLeft = bounds.left + element.clientLeft;
                    const visibleTop = bounds.top + element.clientTop;
                    const visibleRight = visibleLeft + element.clientWidth;
                    const visibleBottom = visibleTop + element.clientHeight;
                    const vcaChannelRows = Array.from(
                        element.querySelectorAll('[role="row"][aria-label$="VCA channel"]')
                    );
                    return vcaChannelRows.filter((row) => {
                        const rect = row.getBoundingClientRect();
                        const name = row.querySelector('.mixer-strip-name');
                        if (!name) {
                            return false;
                        }

                        const nameRect = name.getBoundingClientRect();
                        return (
                            rect.width > 0 &&
                            rect.height > 0 &&
                            rect.left >= visibleLeft - 0.5 &&
                            rect.right <= visibleRight + 0.5 &&
                            rect.top >= visibleTop - 0.5 &&
                            rect.bottom <= visibleBottom + 0.5 &&
                            nameRect.width > 0 &&
                            nameRect.height > 0 &&
                            nameRect.top >= visibleTop - 0.5 &&
                            nameRect.bottom <= visibleBottom + 0.5
                        );
                    }).length;
                })
            )
            .toBeGreaterThanOrEqual(8);
    });
});
