import { expect, test } from './e2eTest';
import { launch_from_template, setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

import type { Page } from '@playwright/test';

/**
 * #8436 — the Analysis dock's LUFS and Phase Correlation cards must keep
 * their readings inside their own boxes. The LUFS card stacks a canvas above
 * its integrated numeric readout, and Phase Correlation draws a full-width
 * meter; both cards used fixed dimensions that ignored the wrapped header
 * and the content they stacked, so the card body clipped the reading.
 */

type Rect = { top: number; bottom: number; left: number; right: number; width: number; height: number };

type DockGeometry = {
    dockHeight: number;
    scroll: {
        viewport: Rect;
        clientHeight: number;
        scrollHeight: number;
        spaceBelowContent: number;
        contentFits: boolean;
    };
    lufs: {
        card: Rect;
        body: Rect;
        canvas: Rect;
        readout: Rect;
        label: Rect;
        ariaLabel: string;
        readoutText: string;
    };
    phase: { card: Rect; body: Rect; meter: Rect; canvas: Rect };
};

async function readDockGeometry(page: Page): Promise<DockGeometry> {
    return page.evaluate(() => {
        const required = <ElementType extends Element>(element: ElementType | null, what: string): ElementType => {
            if (!element) {
                throw new Error(`Missing ${what}`);
            }
            return element;
        };
        const rectOf = (element: Element) => {
            const rect = element.getBoundingClientRect();
            return {
                top: rect.top,
                bottom: rect.bottom,
                left: rect.left,
                right: rect.right,
                width: rect.width,
                height: rect.height,
            };
        };
        const tabpanel = required(document.querySelector('#bottom-dock-tabpanel'), 'bottom dock tabpanel');
        const viewport = required(
            tabpanel.querySelector('[data-slot="scroll-area-viewport"]'),
            'Analysis scroll viewport'
        );
        const cardByHeading = (name: string): HTMLElement => {
            const heading = Array.from(tabpanel.querySelectorAll('h3')).find(
                (candidate) => candidate.textContent?.trim() === name
            );
            return required(heading?.closest<HTMLElement>('.daw-analysis-card') ?? null, `${name} card`);
        };
        const bodyOf = (card: HTMLElement): HTMLElement => {
            const body = card.children[1];
            if (!(body instanceof HTMLElement)) {
                throw new Error('Analysis card body missing');
            }
            return body;
        };

        const lufsCard = cardByHeading('LUFS');
        const phaseCard = cardByHeading('Phase Correlation');
        const lufsCanvas = required(
            lufsCard.querySelector<HTMLCanvasElement>('canvas[aria-label^="LUFS:"]'),
            'LUFS canvas'
        );
        const spans = Array.from(lufsCard.querySelectorAll('span'));
        const lufsReadout = required(
            spans.find((span) => /LUFS$/.test(span.textContent?.trim() ?? '')) ?? null,
            'LUFS numeric readout'
        );
        const lufsLabel = required(
            spans.find((span) => span.textContent?.trim() === 'I') ?? null,
            'LUFS integrated label'
        );
        const phaseMeter = required(phaseCard.querySelector<HTMLElement>('[role="meter"]'), 'Phase correlation meter');
        const phaseCanvas = required(phaseCard.querySelector<HTMLCanvasElement>('canvas'), 'Phase correlation canvas');
        const row = required(lufsCard.parentElement, 'Analysis card row');
        const viewportRect = viewport.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();

        return {
            dockHeight: required(tabpanel.parentElement, 'bottom dock surface').getBoundingClientRect().height,
            scroll: {
                viewport: rectOf(viewport),
                clientHeight: viewport.clientHeight,
                scrollHeight: viewport.scrollHeight,
                spaceBelowContent: viewportRect.bottom - rowRect.bottom,
                contentFits: rowRect.bottom <= viewportRect.bottom + 0.01,
            },
            lufs: {
                card: rectOf(lufsCard),
                body: rectOf(bodyOf(lufsCard)),
                canvas: rectOf(lufsCanvas),
                readout: rectOf(lufsReadout),
                label: rectOf(lufsLabel),
                ariaLabel: lufsCanvas.getAttribute('aria-label') ?? '',
                readoutText: lufsReadout.textContent?.trim() ?? '',
            },
            phase: {
                card: rectOf(phaseCard),
                body: rectOf(bodyOf(phaseCard)),
                meter: rectOf(phaseMeter),
                canvas: rectOf(phaseCanvas),
            },
        };
    });
}

function expectInside(inner: Rect, container: Rect, what: string): void {
    expect(inner.left, `${what}: left`).toBeGreaterThanOrEqual(container.left - 0.01);
    expect(inner.top, `${what}: top`).toBeGreaterThanOrEqual(container.top - 0.01);
    expect(inner.right, `${what}: right`).toBeLessThanOrEqual(container.right + 0.01);
    expect(inner.bottom, `${what}: bottom`).toBeLessThanOrEqual(container.bottom + 0.01);
}

function expectReadingsFitted(geometry: DockGeometry): void {
    expect(geometry.lufs.readout.height).toBeGreaterThan(0);
    expect(geometry.lufs.label.height).toBeGreaterThan(0);
    expect(geometry.lufs.canvas.height).toBeGreaterThan(0);
    expect(geometry.phase.meter.height).toBeGreaterThan(0);

    expectInside(geometry.lufs.readout, geometry.lufs.card, 'LUFS numeric readout in its card');
    expectInside(geometry.lufs.readout, geometry.lufs.body, 'LUFS numeric readout in its body');
    expectInside(geometry.lufs.label, geometry.lufs.card, 'LUFS integrated label in its card');
    expectInside(geometry.lufs.label, geometry.lufs.body, 'LUFS integrated label in its body');
    expectInside(geometry.lufs.canvas, geometry.lufs.card, 'LUFS canvas in its card');
    expectInside(geometry.lufs.canvas, geometry.lufs.body, 'LUFS canvas in its body');
    expectInside(geometry.phase.meter, geometry.phase.card, 'Phase Correlation meter in its card');
    expectInside(geometry.phase.meter, geometry.phase.body, 'Phase Correlation meter in its body');
    expectInside(geometry.phase.canvas, geometry.phase.card, 'Phase Correlation canvas in its card');
    expectInside(geometry.phase.canvas, geometry.phase.body, 'Phase Correlation canvas in its body');
}

async function ensureTogglePressed(page: Page, testId: string): Promise<void> {
    const toggle = page.getByTestId(testId);
    await expect(toggle).toBeVisible();
    if ((await toggle.getAttribute('aria-pressed')) === 'false') {
        await toggle.click();
    }
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
}

async function dragDockEdge(page: Page, deltaY: number): Promise<void> {
    const separator = page.getByRole('separator', { name: 'Resize mixer panel' });
    const box = await separator.boundingBox();
    if (!box) {
        throw new Error('Resize mixer panel separator has no rendered box');
    }
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - deltaY, { steps: 20 });
    await page.mouse.up();
}

test('LUFS and Phase Correlation readings stay inside their cards through dock resize', async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1500, height: 940 });
    await setupWorkspace(page);
    await launch_from_template({ page, template_name: /EDM/i });
    await wait_for_workspace_ready(page);

    await ensureTogglePressed(page, 'toggle-browser');
    await ensureTogglePressed(page, 'toggle-inspector');
    await ensureTogglePressed(page, 'toggle-bottom-dock');
    await page.locator('#bottom-dock-tab-analysis').click();

    await expect(page.getByRole('heading', { name: 'LUFS', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Phase Correlation', exact: true })).toBeVisible();
    await expect.poll(async () => (await readDockGeometry(page)).lufs.canvas.height).toBeGreaterThan(0);
    await expect.poll(async () => (await readDockGeometry(page)).phase.canvas.height).toBeGreaterThan(0);

    // Drag the top edge up until every Analysis card fits with space below.
    const separator = page.getByRole('separator', { name: 'Resize mixer panel' });
    await expect(separator).toBeVisible();
    let geometry = await readDockGeometry(page);
    let drags = 0;
    while (drags < 8 && !(geometry.scroll.contentFits && geometry.scroll.spaceBelowContent > 4)) {
        const previousHeight = geometry.dockHeight;
        await dragDockEdge(page, 80);
        await expect.poll(async () => (await readDockGeometry(page)).dockHeight).toBeGreaterThan(previousHeight);
        geometry = await readDockGeometry(page);
        drags += 1;
    }
    expect(drags, 'drag count before all Analysis cards fit').toBeLessThan(8);
    geometry = await readDockGeometry(page);
    expect(geometry.scroll.contentFits).toBe(true);
    expect(geometry.scroll.spaceBelowContent).toBeGreaterThan(4);
    expectInside(geometry.lufs.card, geometry.scroll.viewport, 'LUFS card in the enlarged dock viewport');
    expectInside(geometry.phase.card, geometry.scroll.viewport, 'Phase Correlation card in the enlarged dock viewport');

    expectReadingsFitted(geometry);

    // The accessible reading keeps its established three-value shape and the
    // visible integrated readout agrees with the integrated measurement.
    const reading = '(?:-∞|-?\\d+\\.\\d+)';
    expect(geometry.lufs.ariaLabel).toMatch(
        new RegExp(`^LUFS: Momentary ${reading}, Short-term ${reading}, Integrated ${reading}$`)
    );
    const integrated = /Integrated (.*)$/.exec(geometry.lufs.ariaLabel)?.[1] ?? '';
    expect(geometry.lufs.readoutText).toContain(integrated);

    await test.info().attach('analysis-dock-enlarged-geometry.json', {
        contentType: 'application/json',
        body: JSON.stringify(geometry, null, 2),
    });

    // Shrink with the separator's own keyboard controls: the cards still fit
    // their own boxes even when the dock starts scrolling the list.
    await separator.focus();
    const enlargedHeight = geometry.dockHeight;
    for (let press = 0; press < 10; press += 1) {
        await separator.press('ArrowDown');
    }
    await expect.poll(async () => (await readDockGeometry(page)).dockHeight).toBe(enlargedHeight - 100);
    const smaller = await readDockGeometry(page);
    expect(smaller.scroll.scrollHeight).toBeGreaterThan(smaller.scroll.clientHeight);
    expectReadingsFitted(smaller);

    const dockViewport = page.locator('#bottom-dock-tabpanel [data-slot="scroll-area-viewport"]');
    await dockViewport.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
    });
    const scrolled = await readDockGeometry(page);
    expectInside(scrolled.phase.card, scrolled.scroll.viewport, 'Phase Correlation card in the scrolled dock viewport');
    expectReadingsFitted(scrolled);

    for (let press = 0; press < 10; press += 1) {
        await separator.press('ArrowUp');
    }
    await expect.poll(async () => (await readDockGeometry(page)).dockHeight).toBe(enlargedHeight);
    await dockViewport.evaluate((element) => {
        element.scrollTop = 0;
    });
    const restored = await readDockGeometry(page);
    expect(restored.scroll.contentFits).toBe(true);
    expectReadingsFitted(restored);
});
