import { type Locator } from '@playwright/test';

import { expect, test } from './e2eTest';
import { close_view_menu, hover_track_row, launch_new_project, open_view_menu, setupWorkspace } from './e2eUtils';

const effectiveWidths = [1440, 1320, 1319, 1200, 1024, 819, 683, 640, 512, 480, 410, 341, 320, 256];
const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
const longProjectName = 'A maximum length dirty project name that must never cover the command prompt';

const expectBelowBar = async (surface: Locator, bar: Locator): Promise<void> => {
    // A popover waits outside the viewport until it is placed, and only then starts to grow into its size.
    await expect(surface).toBeInViewport();
    await surface.evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished));
    });

    const surfaceBounds = await surface.boundingBox();
    const barBounds = await bar.boundingBox();
    if (surfaceBounds === null || barBounds === null) {
        throw new Error('The surface or its bar has no bounds');
    }
    expect(surfaceBounds.y).toBeGreaterThanOrEqual(barBounds.y + barBounds.height);
};

test.describe('Responsive transport bar', () => {
    test('keeps topbar controls visible and non-overlapping at every supported effective width', async ({ page }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.keyboard.press(`${modifier}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();
        await hover_track_row(
            page
                .getByRole('grid', { name: /Track list/i })
                .getByRole('button', { name: /^Arm / })
                .first()
        );
        await page
            .getByRole('grid', { name: /Track list/i })
            .getByRole('button', { name: /^Arm / })
            .first()
            .click();
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
        await page.locator('input.daw-readout-well').fill(longProjectName);
        await page.locator('input.daw-readout-well').press('Enter');
        await expect(page.getByTitle('Unsaved changes')).toBeVisible();

        for (const width of effectiveWidths) {
            await page.setViewportSize({ width, height: 900 });
            // The wrap re-layout after a viewport change is asynchronous;
            // measuring in the same frame can observe the pre-wrap geometry
            // as transient overlaps. Wait two frames so the post-resize
            // layout has rendered before reading control bounds.
            await page.evaluate(
                () =>
                    new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
            );
            await expect(page.getByTestId('transport-play')).toBeVisible();
            await expect(page.getByTestId('transport-stop')).toBeVisible();
            await expect(page.getByTestId('transport-record')).toBeVisible();
            await expect(page.getByTestId('transport-loop')).toBeVisible();
            await expect(page.getByTestId('playback-options')).toBeVisible();
            if (width >= 1000) {
                await expect(page.getByTestId('transport-metronome')).toBeVisible();
                await expect(page.getByTestId('transport-punch')).toBeVisible();
                await expect(page.getByTestId('transport-countin')).toBeVisible();
            }
            // The narrowest windows that still draw each: the header's container queries must not fire early.
            if (width === 320) {
                await expect(page.locator('.transport-bar__title-prompt')).toHaveCSS('display', 'flex');
            }
            if (width === 480) {
                await expect(page.locator('.transport-bar__playhead')).toBeVisible();
            }

            const geometry = await page.evaluate(() => {
                const header = document.querySelector('header[aria-label="Transport controls"]');
                if (header === null) {
                    throw new Error('Transport header was not found');
                }
                const headerBounds = header.getBoundingClientRect();
                const controlSelector = 'button, input, [role="radio"], [role="spinbutton"]';
                // Each row is drawn on its own plate, which its controls must not leave.
                const outsidePlate = Array.from(header.children).flatMap((plate) => {
                    const plateBounds = plate.getBoundingClientRect();
                    return Array.from(plate.querySelectorAll<HTMLElement>(controlSelector)).flatMap((control) => {
                        const bounds = control.getBoundingClientRect();
                        const inside =
                            bounds.left >= plateBounds.left &&
                            bounds.right <= plateBounds.right &&
                            bounds.top >= plateBounds.top &&
                            bounds.bottom <= plateBounds.bottom;
                        if (bounds.width === 0 || bounds.height === 0 || inside) {
                            return [];
                        }
                        return [control.getAttribute('aria-label') ?? control.dataset.testid ?? 'unnamed'];
                    });
                });
                const controls = Array.from(header.querySelectorAll<HTMLElement>(controlSelector))
                    .map((control) => {
                        const bounds = control.getBoundingClientRect();
                        return {
                            name: control.getAttribute('aria-label') ?? control.dataset.testid ?? 'unnamed',
                            left: bounds.left,
                            top: bounds.top,
                            right: bounds.right,
                            bottom: bounds.bottom,
                            width: bounds.width,
                            height: bounds.height,
                        };
                    })
                    .filter((control) => control.width > 0 && control.height > 0);
                const intersections = controls.flatMap((control, index) =>
                    controls.slice(index + 1).flatMap((candidate) => {
                        const overlaps =
                            control.left < candidate.right &&
                            control.right > candidate.left &&
                            control.top < candidate.bottom &&
                            control.bottom > candidate.top;
                        if (overlaps) {
                            return [`${control.name} / ${candidate.name}`];
                        }
                        return [];
                    })
                );
                const escaped = controls
                    .filter((control) => control.left < headerBounds.left || control.right > headerBounds.right)
                    .map((control) => control.name);
                const verticallyEscaped = controls
                    .filter((control) => control.top < headerBounds.top || control.bottom > headerBounds.bottom)
                    .map((control) => control.name);
                return { headerHeight: headerBounds.height, intersections, escaped, verticallyEscaped, outsidePlate };
            });

            expect(geometry.headerHeight).toBe(102);
            expect(geometry.intersections, `${width}px overlaps`).toEqual([]);
            expect(geometry.escaped, `${width}px escape`).toEqual([]);
            expect(geometry.verticallyEscaped, `${width}px vertical escape`).toEqual([]);
            expect(geometry.outsidePlate, `${width}px outside its plate`).toEqual([]);
        }

        await page.setViewportSize({ width: 512, height: 900 });
        await page.getByRole('button', { name: 'More transport controls' }).click();
        await expect(page.getByRole('button', { name: /Editing tools:/ })).toBeVisible();

        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'Playback options' }).click();
        await expect(page.getByRole('button', { name: 'Overdub' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Metronome', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Punch', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Count-in', exact: true })).toBeVisible();
        await expect(page.getByLabel('Punch-in position in bars and beats')).toBeVisible();
        await expect(page.getByLabel('Punch-out position in bars and beats')).toBeVisible();
        await expect(page.getByRole('radiogroup', { name: 'Solo mode' })).toBeVisible();

        await page.keyboard.press('Escape');
        await expect(page.getByRole('button', { name: 'Playback options' })).toBeFocused();

        for (const width of [1024, 512]) {
            await page.setViewportSize({ width, height: 900 });
            await page.getByTestId('project-name').click();
            await expect(page.getByRole('menu', { name: 'Project menu' })).toBeVisible();
            await page.keyboard.press('Escape');
        }
    });

    test('opens each surface below the bar that holds its trigger', async ({ page }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
        const projectBar = page.locator('.transport-bar__project-plate');
        const actionBar = page.locator('.transport-bar__action-row');
        const commandField = page.locator('.transport-bar__prompt-field input');
        const commandWindow = page.locator('.transport-bar__prompt-window');

        const actionSurfaces = [
            { trigger: page.getByRole('button', { name: /^Tempo: .+ BPM\. Click to edit\.$/ }), name: 'Tempo' },
            {
                trigger: page.getByRole('button', { name: 'Time signature: 4/4. Click to edit.', exact: true }),
                name: 'Time signature',
            },
            { trigger: page.getByRole('button', { name: 'Playback options' }), name: 'Playback options' },
        ];
        for (const { trigger, name } of actionSurfaces) {
            await trigger.click();
            const surface = page.getByRole('dialog', { name, exact: true });
            await expectBelowBar(surface, actionBar);
            await page.keyboard.press('Escape');
            await expect(surface).toHaveCount(0);
        }

        await commandField.click();
        await expectBelowBar(commandWindow, projectBar);
        await page.keyboard.press('Escape');
        await expect(commandWindow).toHaveCount(0);

        await page.setViewportSize({ width: 683, height: 900 });
        await page.getByRole('button', { name: 'More transport controls' }).click();
        const moreSurface = page.getByRole('dialog', { name: 'More transport controls' });
        await expectBelowBar(moreSurface, actionBar);
        await page.keyboard.press('Escape');
        await expect(moreSurface).toHaveCount(0);

        // At this width the command window hangs from the project plate instead of from its field.
        await commandField.click();
        await expectBelowBar(commandWindow, projectBar);
    });

    test('does not duplicate compact actions when More is open', async ({ page }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.setViewportSize({ width: 819, height: 900 });

        await page.getByRole('button', { name: 'More transport controls' }).click();
        await expect(page.getByRole('button', { name: 'Follow playhead' })).toHaveCount(1);
        await expect(page.getByRole('button', { name: /Editing tools:/ })).toHaveCount(1);
        await expect(page.getByRole('radiogroup', { name: 'Solo mode' })).toHaveCount(0);
        await expect(page.locator('button[aria-label="Undo"]:visible')).toHaveCount(1);

        const moreTrigger = page.getByRole('button', { name: 'More transport controls' });
        await expect(page.getByRole('tooltip')).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog', { name: 'More transport controls' })).toHaveCount(0);
        await expect(moreTrigger).toBeFocused();
        await moreTrigger.click();
        await page.getByRole('button', { name: /Editing tools:/ }).click();
        const tools = page.getByRole('radiogroup', { name: 'Editing tools' });
        await expect(tools).toHaveCount(1);
        await expect(tools.getByRole('radio')).toHaveCount(6);
        await expect(tools.locator('[role="radio"][aria-checked="true"]')).toHaveCount(1);
    });

    test('keeps More open across compact and minimal widths', async ({ page }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.setViewportSize({ width: 819, height: 900 });

        await page.getByRole('button', { name: 'More transport controls' }).click();
        await expect(page.getByRole('button', { name: /Editing tools:/ })).toBeVisible();
        await page.setViewportSize({ width: 683, height: 900 });
        await expect(page.getByRole('button', { name: /Editing tools:/ })).toBeVisible();
    });

    test('reconciles transport disclosures across responsive transitions', async ({ page }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);

        await page.getByRole('button', { name: 'Playback options' }).click();
        await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(1);
        await page.setViewportSize({ width: 1179, height: 900 });
        await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(1);
        await page.setViewportSize({ width: 999, height: 900 });
        await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(1);
        await page.setViewportSize({ width: 1180, height: 900 });
        await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(1);
        await page.keyboard.press('Escape');

        await page.setViewportSize({ width: 999, height: 900 });
        const moreTrigger = page.getByRole('button', { name: 'More transport controls' });
        await moreTrigger.click();
        await expect(page.getByRole('dialog', { name: 'More transport controls' })).toHaveCount(1);
        await page.getByRole('button', { name: /Editing tools:/ }).click();
        await expect(page.getByRole('dialog', { name: 'Editing tools' })).toHaveCount(1);
        await expect(moreTrigger).toHaveAttribute('aria-expanded', 'true');
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog', { name: 'Editing tools' })).toHaveCount(0);
        await expect(moreTrigger).toHaveAttribute('aria-expanded', 'true');
        await page.keyboard.press('Escape');
        await expect(moreTrigger).toHaveAttribute('aria-expanded', 'false');
        await expect(moreTrigger).toBeFocused();

        await moreTrigger.click();
        await expect(page.getByRole('dialog', { name: 'More transport controls' })).toHaveCount(1);
        await page.setViewportSize({ width: 1000, height: 900 });
        await expect(page.getByRole('dialog', { name: 'More transport controls' })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Stop' })).toBeFocused();
        await page.setViewportSize({ width: 999, height: 900 });
        await page.getByRole('button', { name: 'More transport controls' }).click();
        await expect(page.getByRole('dialog', { name: 'More transport controls' })).toHaveCount(1);
    });

    test('unmounts mode-specific disclosures at the compact boundary', async ({ page }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);

        await page.setViewportSize({ width: 1179, height: 900 });
        // The View menu is in every layout, so it stays open across this boundary.
        await open_view_menu(page);
        await page.setViewportSize({ width: 1180, height: 900 });
        await expect(page.getByRole('menu', { name: 'View', exact: true })).toHaveCount(1);
        await close_view_menu(page);

        await page.setViewportSize({ width: 999, height: 900 });
        await page.getByRole('button', { name: 'More transport controls' }).click();
        await page.getByRole('button', { name: /Editing tools:/ }).click();
        await expect(page.getByRole('dialog', { name: 'Editing tools' })).toHaveCount(1);
        await page.setViewportSize({ width: 1000, height: 900 });
        await expect(page.getByRole('dialog', { name: 'More transport controls' })).toHaveCount(0);
        await expect(page.getByRole('dialog', { name: 'Editing tools' })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Stop' })).toBeFocused();
    });
});
