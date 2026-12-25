import { type Frame, type FrameLocator, type Page } from '@playwright/test';
import { stringify as superjsonStringify } from 'superjson';

import { expect, test } from './e2eTest';
import { LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS } from './e2eUtils';

const OUTER_VIEWPORT = { width: 1150, height: 1264 };
const MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';
const CARD_LABELS = ['Engine', 'UI CPU', 'JS MEM', 'AI Model', 'Sample rate', 'Output latency'] as const;
/** The footer widths under which a readout leaves the bar. The output level and its meter never do. */
const READOUT_FLOORS = { latency: 900, rate: 830 } as const;
/** From this footer width up, everything in the bar fits one line. */
const ONE_LINE_WIDTH = 683;
const LINE_HEIGHT = 20;

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type StatusGeometry = {
    footer: Rect | null;
    shown: { latency: boolean; rate: boolean; meterDrawing: boolean; level: boolean };
    controls: Array<{ name: string; rect: Rect }>;
    /** Elements holding more than their box shows, spoken-only text aside. */
    cutOff: string[];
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
        // The level stands for the whole Out group, so that its label and meter are checked with the figure.
        const box = (element: HTMLElement): Element =>
            element.dataset.testid === 'status-level' ? (element.parentElement ?? element) : element;
        const controls = Array.from(
            footer?.querySelectorAll<HTMLElement>(
                'button, [data-testid^="status-"], [aria-label^="Monitoring:"], [aria-label*="CV/Gate"]'
            ) ?? []
        )
            .filter(visible)
            .map((element) => ({
                name: element.getAttribute('aria-label') ?? element.textContent.trim(),
                rect: copy(box(element).getBoundingClientRect()),
            }));
        const cutOff = Array.from(footer ? [footer, ...footer.querySelectorAll<HTMLElement>('*')] : [])
            .filter((element) => !element.closest('.sr-only') && element.clientWidth > 0)
            .filter((element) => element.scrollWidth > element.clientWidth)
            .map((element) => element.getAttribute('aria-label') ?? element.textContent.trim());
        return {
            cutOff,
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

/** How wide the widest level the meter can write is, against the box kept for it. */
async function widestLevelFit(frame: Frame): Promise<{ text: number; box: number }> {
    return frame.evaluate(() => {
        const level = document.querySelector('footer[aria-label="Application status"] [data-testid="status-level"]');
        const written = level?.firstChild;
        if (!level || !written) {
            throw new Error('The output level readout is unavailable');
        }
        // Written and put back in one task, so that no frame of the meter comes between.
        const before = written.nodeValue;
        written.nodeValue = '-897.1 dB';
        const range = document.createRange();
        range.selectNodeContents(level);
        const fit = { text: range.getBoundingClientRect().width, box: level.getBoundingClientRect().width };
        written.nodeValue = before;
        return fit;
    });
}

/** How wide the fullest CPU warning is, against the width kept for it. */
async function fullestCpuAlertFit(frame: Frame): Promise<{ text: number; box: number }> {
    return frame.evaluate(() => {
        const alert = document.querySelector<HTMLElement>(
            'footer[aria-label="Application status"] [data-testid="status-cpu-alert"]'
        );
        if (!alert) {
            throw new Error('The CPU warning is unavailable');
        }
        // Shown, written and put back in one task, so that no frame of the meter comes between.
        const { hidden, textContent } = alert;
        alert.hidden = false;
        alert.textContent = 'UI CPU 100%';
        const range = document.createRange();
        range.selectNodeContents(alert);
        // The kept width is the least one: the element itself would grow to hold longer words.
        const fit = {
            text: range.getBoundingClientRect().width,
            box: Number.parseFloat(window.getComputedStyle(alert).minWidth),
        };
        alert.textContent = textContent;
        alert.hidden = hidden;
        return fit;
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
    if (footer.width >= ONE_LINE_WIDTH) {
        expect(footer.height).toBeCloseTo(LINE_HEIGHT, 0);
    } else {
        expect(Math.round(footer.height) % LINE_HEIGHT, 'whole lines').toBe(0);
    }
    expect(geometry.shown).toEqual({
        latency: footer.width >= READOUT_FLOORS.latency,
        rate: footer.width >= READOUT_FLOORS.rate,
        meterDrawing: true,
        level: true,
    });
    expect(geometry.cutOff, 'status cut off').toEqual([]);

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

            const levelFit = await widestLevelFit(frame);
            evidence.levelFit = levelFit;
            expect(levelFit.text, 'widest level fits its box').toBeLessThanOrEqual(levelFit.box);

            const cpuAlertFit = await fullestCpuAlertFit(frame);
            evidence.cpuAlertFit = cpuAlertFit;
            expect(cpuAlertFit.text, 'fullest CPU warning fits its box').toBeLessThanOrEqual(cpuAlertFit.box);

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

test('keeps the drawn meter and the keys as latency and rate leave a narrowing footer', async ({ page }) => {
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

/** Footer widths too narrow for one line. */
const WRAPPING_WIDTHS = [256, 320, 341, 410, 512] as const;

test('wraps a narrow footer onto whole lines, with nothing cut off and the card above it', async ({ page }) => {
    test.setTimeout(240_000);
    const { frame, app } = await openScaledApplication(page);
    await runPaletteCommand(page, app, 'Toggle Mono Monitoring');
    await runPaletteCommand(page, app, 'Add CV Pitch Output');

    for (const width of WRAPPING_WIDTHS) {
        await page.setViewportSize({ width, height: OUTER_VIEWPORT.height });
        await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(width);
        const geometry = await statusGeometry(frame);
        expectStatusLayout(geometry);

        await app.getByRole('button', { name: /^Audio / }).click();
        const card = app.getByRole('dialog', { name: 'Audio status' });
        await expect(card).toBeVisible();
        const footerBox = requireValue(await app.getByRole('contentinfo').boundingBox(), 'footer box');
        // Polled, as the card settles into its place after it opens.
        await expect
            .poll(async () => {
                const cardBox = requireValue(await card.boundingBox(), 'card box');
                return cardBox.y + cardBox.height;
            })
            .toBeLessThanOrEqual(footerBox.y);
        await page.keyboard.press('Escape');
        await expect(card).toHaveCount(0);
    }
});

test('keeps an idle footer on one line from the width that holds it', async ({ page }) => {
    test.setTimeout(240_000);
    const { frame, app } = await openScaledApplication(page);

    for (const width of [ONE_LINE_WIDTH, 800, OUTER_VIEWPORT.width]) {
        await page.setViewportSize({ width, height: OUTER_VIEWPORT.height });
        await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(width);
        const geometry = await statusGeometry(frame);
        expect(requireValue(geometry.footer, 'status footer').height).toBeCloseTo(LINE_HEIGHT, 0);
        expect(geometry.cutOff, 'status cut off').toEqual([]);
    }
    await expect(app.getByRole('contentinfo')).toBeVisible();
});

test('keeps the audio card and its focus through a footer width change at 2 UI scale', async ({ page }) => {
    test.setTimeout(240_000);
    const { frame, app } = await openScaledApplication(page);
    await setDisplayScale(app, frame, 2);

    const key = app.getByRole('button', { name: /^Audio / });
    await key.click();
    const card = app.getByRole('dialog', { name: 'Audio status' });
    const source = card.getByRole('link', { name: 'Source' });
    // The card takes focus as it opens, and Source is a few stops further on.
    await expect.poll(() => card.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    for (let stop = 0; stop < 10; stop += 1) {
        if (await source.evaluate((element) => element === document.activeElement)) {
            break;
        }
        await page.keyboard.press('Tab');
    }
    await expect(source).toBeFocused();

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
