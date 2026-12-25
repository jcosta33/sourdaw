import { type Frame, type FrameLocator, type Page } from '@playwright/test';
import { stringify as superjsonStringify } from 'superjson';

import { expect, test } from './e2eTest';
import { LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS } from './e2eUtils';

const OUTER_VIEWPORT = { width: 1150, height: 1264 };
const MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';
const CARD_LABELS = ['Engine', 'UI CPU', 'JS MEM', 'AI Model', 'Sample rate', 'Output latency'] as const;
/** The footer widths under which a readout leaves the bar. The output level in dB never does. */
const READOUT_FLOORS = { latency: 900, rate: 830, meterDrawing: 770 } as const;

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type StatusGeometry = {
    footer: Rect | null;
    shown: { latency: boolean; rate: boolean; meterDrawing: boolean; level: boolean };
    controls: Array<{ name: string; rect: Rect }>;
};

function requireValue<Value>(value: Value | null | undefined, label: string): Value {
    if (value === null || value === undefined) {
        throw new Error(`${label} is unavailable`);
    }
    return value;
}

async function findApplicationFrame(page: Page): Promise<Frame> {
    await expect(page.locator('iframe[title="Sourdaw"]')).toHaveCount(1);
    const frame = page.frames().find((candidate) => candidate.parentFrame() === page.mainFrame());
    if (frame === undefined) {
        throw new Error('The browser display-scale host did not create an application frame');
    }
    return frame;
}

async function openPreferences(app: FrameLocator, frame: Frame): Promise<void> {
    const compactTransport = await frame.evaluate(() => window.innerWidth <= 1199);
    if (compactTransport) {
        await app.getByRole('button', { name: 'View and panel controls' }).click();
        await app.getByRole('button', { name: 'Preferences', exact: true }).click();
        return;
    }
    await app.getByRole('button', { name: 'Open Preferences' }).click();
}

async function setDisplayScale(app: FrameLocator, frame: Frame, scale: number): Promise<void> {
    await openPreferences(app, frame);
    const dialog = app.getByRole('dialog').filter({ hasText: /Preferences/i });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Appearance', exact: true }).click();

    const slider = dialog.getByRole('slider', { name: 'UI Scale' });
    await slider.press('Home');
    for (let step = 0; step < Math.round((scale - 0.5) / 0.05); step += 1) {
        await slider.press('ArrowRight');
    }
    await expect(slider).toHaveAttribute('aria-valuenow', String(scale * 100));
    await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(Math.round(OUTER_VIEWPORT.width / scale));
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
}

async function runPaletteCommand(page: Page, app: FrameLocator, label: string): Promise<void> {
    await page.keyboard.press(`${MODIFIER}+k`);
    const palette = app.getByRole('dialog', { name: /Command Palette/i });
    await expect(palette).toBeVisible();
    const input = palette.getByPlaceholder('Type a command...', { exact: true });
    await input.fill(label);
    await palette.getByRole('option', { name: new RegExp(`^${label}`) }).click();
    await expect(palette).toHaveCount(0);
}

async function statusGeometry(frame: Frame): Promise<StatusGeometry> {
    return frame.evaluate(() => {
        const copy = (rect: DOMRect): Rect => ({
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
        });
        const visible = (element: Element): boolean => {
            const style = window.getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        };
        const footer = document.querySelector<HTMLElement>('footer[aria-label="Application status"]');
        const shown = (selector: string): boolean => {
            const element = footer?.querySelector(selector);
            return element !== null && element !== undefined && visible(element);
        };
        const meterLabel = Array.from(footer?.querySelectorAll('span') ?? []).find(
            (element) => element.children.length === 0 && element.textContent.trim() === 'Out'
        );
        const controls = Array.from(
            footer?.querySelectorAll<HTMLElement>(
                'button, [data-testid^="status-"], [aria-label^="Monitoring:"], [aria-label*="CV/Gate"]'
            ) ?? []
        )
            .filter(visible)
            .map((element) => ({
                name: element.getAttribute('aria-label') ?? element.textContent.trim(),
                rect: copy(element.getBoundingClientRect()),
            }));
        return {
            footer: footer ? copy(footer.getBoundingClientRect()) : null,
            shown: {
                latency: shown('[data-testid="status-latency"]'),
                rate: shown('[data-testid="status-sample-rate"]'),
                meterDrawing: meterLabel !== undefined && visible(meterLabel),
                level: shown('[data-testid="status-level"]'),
            },
            controls,
        };
    });
}

function intersects(first: Rect, second: Rect): boolean {
    return (
        first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top
    );
}

function isContained(inner: Rect, outer: Rect): boolean {
    return (
        inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom
    );
}

function expectStatusLayout(geometry: StatusGeometry): void {
    const footer = requireValue(geometry.footer, 'status footer');
    expect(footer.height).toBeCloseTo(20, 0);
    expect(geometry.shown).toEqual({
        latency: footer.width >= READOUT_FLOORS.latency,
        rate: footer.width >= READOUT_FLOORS.rate,
        meterDrawing: footer.width >= READOUT_FLOORS.meterDrawing,
        level: true,
    });

    const names = geometry.controls.map((control) => control.name);
    for (const essential of [/^Audio /, /MIDI/, /Toggle collaboration panel$/]) {
        expect(
            names.some((name) => essential.test(name)),
            `${essential.source} stays`
        ).toBe(true);
    }
    expect(names).toContain('Monitoring: Mono active');
    expect(names).toContain('1 CV/Gate output configured');

    for (const control of geometry.controls) {
        expect(isContained(control.rect, footer), `${control.name} containment`).toBe(true);
    }
    const intersections = geometry.controls.flatMap((control, index) =>
        geometry.controls
            .slice(index + 1)
            .flatMap((candidate) =>
                intersects(control.rect, candidate.rect) ? [`${control.name} / ${candidate.name}`] : []
            )
    );
    expect(intersections, 'status intersections').toEqual([]);
}

async function openScaledApplication(page: Page): Promise<{ frame: Frame; app: FrameLocator }> {
    await page.setViewportSize(OUTER_VIEWPORT);
    const alphaDismissed = superjsonStringify(true);
    await page.addInitScript((dismissed) => {
        if (window.parent !== window) {
            return;
        }
        window.localStorage.clear();
        window.localStorage.setItem('wd:onboarding-completed', '1');
        window.localStorage.setItem('sourdaw-alpha-notice-dismissed', dismissed);
        window.localStorage.setItem('wd:first-load-hint-shown', '1');
    }, alphaDismissed);

    await page.goto('/');
    const frame = await findApplicationFrame(page);
    const app = page.frameLocator('iframe[title="Sourdaw"]');
    await expect(app.getByLabel('Sourdaw — start a project')).toBeVisible({
        timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS,
    });
    await app.locator('#launch-new-project').click();
    await expect(app.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 30_000 });
    return { frame, app };
}

for (const scale of [0.5, 1, 1.25, 2]) {
    test(`status footer keeps essential status and the audio card at ${scale} UI scale`, async ({ page }, testInfo) => {
        test.setTimeout(240_000);
        const evidence: Record<string, unknown> = { outerViewport: OUTER_VIEWPORT, scale };

        try {
            const { frame, app } = await openScaledApplication(page);
            await setDisplayScale(app, frame, scale);
            await runPaletteCommand(page, app, 'Toggle Mono Monitoring');
            await runPaletteCommand(page, app, 'Add CV Pitch Output');

            const geometry = await statusGeometry(frame);
            evidence.geometry = geometry;
            expectStatusLayout(geometry);

            const key = app.getByRole('button', { name: /^Audio / });
            await key.click();
            const card = app.getByRole('dialog', { name: 'Audio status' });
            await expect(card).toBeVisible();
            for (const label of CARD_LABELS) {
                await expect(card.getByText(label, { exact: true })).toBeVisible();
            }
            await expect(card.getByRole('button', { name: 'Third-party licenses' })).toBeVisible();
            await expect(card.getByRole('button', { name: 'Toggle undo history panel' })).toBeVisible();
            for (const name of ['Source', 'Discussions', 'Report a bug']) {
                await expect(card.getByRole('link', { name })).toBeVisible();
            }
            const memoryReadout = card.getByText('JS MEM', { exact: true }).locator('..').getByText(/ MB$/);
            await expect.poll(async () => memoryReadout.innerText()).not.toBe('0 MB');

            await page.keyboard.press('Escape');
            await expect(card).toHaveCount(0);
            await expect(key).toBeFocused();
        } finally {
            await testInfo.attach('status-footer-geometry', {
                body: Buffer.from(JSON.stringify(evidence, null, 2)),
                contentType: 'application/json',
            });
        }
    });
}

/** A footer width inside each band between the floors, where only the readouts under their floor have left. */
const BAND_WIDTHS = [865, 800, 725] as const;

test('drops the drawn meter after latency and rate, and keeps the keys, as the footer narrows', async ({ page }) => {
    test.setTimeout(240_000);
    const { frame, app } = await openScaledApplication(page);
    await runPaletteCommand(page, app, 'Toggle Mono Monitoring');
    await runPaletteCommand(page, app, 'Add CV Pitch Output');

    for (const width of BAND_WIDTHS) {
        await page.setViewportSize({ width, height: OUTER_VIEWPORT.height });
        await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(width);
        const geometry = await statusGeometry(frame);
        expect(requireValue(geometry.footer, 'status footer').width).toBeCloseTo(width, 0);
        expectStatusLayout(geometry);
    }
});

test('keeps the audio card and its focus through a footer width change at 2 UI scale', async ({ page }) => {
    test.setTimeout(240_000);
    const { frame, app } = await openScaledApplication(page);
    await setDisplayScale(app, frame, 2);

    const key = app.getByRole('button', { name: /^Audio / });
    await key.click();
    const card = app.getByRole('dialog', { name: 'Audio status' });
    const source = card.getByRole('link', { name: 'Source' });
    await source.focus();

    await page.setViewportSize({ width: 2400, height: OUTER_VIEWPORT.height });
    await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(1200);
    await expect(card).toBeVisible();
    await expect(source).toBeFocused();

    await page.setViewportSize(OUTER_VIEWPORT);
    await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(575);
    await expect(source).toBeFocused();

    await source.press('Escape');
    await expect(card).toHaveCount(0);
    await expect(key).toBeFocused();
});
