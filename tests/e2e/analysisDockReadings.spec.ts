import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { buildSineWav } from './audioClipFixture';
import { expect, test } from './e2eTest';
import { launch_from_template, select_dock_tab, setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

/**
 * #8436 — the Analysis dock's 5 columns (Spectrum, Oscilloscope, Spectrogram,
 * Stereo, LUFS) fill one full-height row when dock width >= 900px and wrap to
 * two scrollable rows below 900px. LUFS and Phase Correlation (inside Stereo)
 * must keep their readings inside their own flat recesses through dock height
 * resizes, narrow two-row wrap + scroll, and measured audio playback.
 */

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

type Rect = { top: number; bottom: number; left: number; right: number; width: number; height: number };

type DockGeometry = {
    dpr: number;
    dockHeight: number;
    scroll: {
        viewport: Rect;
        clientHeight: number;
        scrollHeight: number;
        contentFits: boolean;
    };
    cards: {
        spectrum: Rect;
        oscilloscope: Rect;
        spectrogram: Rect;
        stereo: Rect;
        lufs: Rect;
    };
    lufs: {
        card: Rect;
        body: Rect;
        canvas: Rect;
        readout: Rect;
        readoutRow: Rect;
        label: Rect;
        ariaLabel: string;
        readoutText: string;
        canvasAttrWidth: number;
        canvasAttrHeight: number;
        readoutLineCount: number;
        readoutRowClientWidth: number;
        readoutRowScrollWidth: number;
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
                (candidate) => candidate.textContent.trim() === name
            );
            return required(heading?.closest<HTMLElement>('[data-slot="analysis-card"]') ?? null, `${name} card`);
        };
        const bodyOf = (card: HTMLElement): HTMLElement => {
            const body = card.children[1];
            if (!(body instanceof HTMLElement)) {
                throw new TypeError('Analysis card body missing');
            }
            return body;
        };

        const spectrumCard = cardByHeading('Spectrum');
        const oscilloscopeCard = cardByHeading('Oscilloscope');
        const spectrogramCard = cardByHeading('Spectrogram');
        const stereoCard = cardByHeading('Stereo');
        const lufsCard = cardByHeading('LUFS');

        const lufsCanvas = required(
            lufsCard.querySelector<HTMLCanvasElement>('canvas[aria-label^="LUFS:"]'),
            'LUFS canvas'
        );
        const spans = Array.from(lufsCard.querySelectorAll('span'));
        const lufsReadout = required(
            spans.find((span) => span.textContent.trim().endsWith('LUFS')) ?? null,
            'LUFS numeric readout'
        );
        const lufsLabel = required(
            spans.find((span) => span.textContent.trim() === 'Integrated') ?? null,
            'LUFS integrated label'
        );
        const readoutRow = required(lufsReadout.parentElement, 'LUFS readout row');
        const phaseMeter = required(stereoCard.querySelector<HTMLElement>('[role="meter"]'), 'Phase correlation meter');
        const phaseCanvas = required(phaseMeter.querySelector<HTMLCanvasElement>('canvas'), 'Phase correlation canvas');
        const phaseBody = required(
            phaseMeter.closest<HTMLElement>('[data-slot="analysis-recess"]'),
            'Phase correlation recess'
        );
        const grid = required(lufsCard.parentElement, 'Analysis card grid');
        const viewportRect = viewport.getBoundingClientRect();
        const gridRect = grid.getBoundingClientRect();

        return {
            dpr: window.devicePixelRatio,
            dockHeight: required(tabpanel.parentElement, 'bottom dock surface').getBoundingClientRect().height,
            scroll: {
                viewport: rectOf(viewport),
                clientHeight: viewport.clientHeight,
                scrollHeight: viewport.scrollHeight,
                contentFits:
                    gridRect.bottom <= viewportRect.bottom + 0.01 &&
                    viewport.scrollHeight <= viewport.clientHeight + 1,
            },
            cards: {
                spectrum: rectOf(spectrumCard),
                oscilloscope: rectOf(oscilloscopeCard),
                spectrogram: rectOf(spectrogramCard),
                stereo: rectOf(stereoCard),
                lufs: rectOf(lufsCard),
            },
            lufs: {
                card: rectOf(lufsCard),
                body: rectOf(bodyOf(lufsCard)),
                canvas: rectOf(lufsCanvas),
                readout: rectOf(lufsReadout),
                readoutRow: rectOf(readoutRow),
                label: rectOf(lufsLabel),
                ariaLabel: lufsCanvas.getAttribute('aria-label') ?? '',
                readoutText: lufsReadout.textContent.trim(),
                canvasAttrWidth: lufsCanvas.width,
                canvasAttrHeight: lufsCanvas.height,
                readoutLineCount: lufsReadout.getClientRects().length,
                readoutRowClientWidth: readoutRow.clientWidth,
                readoutRowScrollWidth: readoutRow.scrollWidth,
            },
            phase: {
                card: rectOf(stereoCard),
                body: rectOf(phaseBody),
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

function expectOneRowFit(geometry: DockGeometry): void {
    expect(geometry.scroll.contentFits, 'one-row layout fits without vertical scroll').toBe(true);
    expectInside(geometry.cards.spectrum, geometry.scroll.viewport, 'Spectrum card in wide dock viewport');
    expectInside(geometry.cards.oscilloscope, geometry.scroll.viewport, 'Oscilloscope card in wide dock viewport');
    expectInside(geometry.cards.spectrogram, geometry.scroll.viewport, 'Spectrogram card in wide dock viewport');
    expectInside(geometry.cards.stereo, geometry.scroll.viewport, 'Stereo card in wide dock viewport');
    expectInside(geometry.cards.lufs, geometry.scroll.viewport, 'LUFS card in wide dock viewport');

    const rowTop = geometry.cards.spectrum.top;
    expect(Math.abs(geometry.cards.oscilloscope.top - rowTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.cards.spectrogram.top - rowTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.cards.stereo.top - rowTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.cards.lufs.top - rowTop)).toBeLessThanOrEqual(1);

    expect(geometry.cards.spectrum.right).toBeLessThanOrEqual(geometry.cards.oscilloscope.left + 0.01);
    expect(geometry.cards.oscilloscope.right).toBeLessThanOrEqual(geometry.cards.spectrogram.left + 0.01);
    expect(geometry.cards.spectrogram.right).toBeLessThanOrEqual(geometry.cards.stereo.left + 0.01);
    expect(geometry.cards.stereo.right).toBeLessThanOrEqual(geometry.cards.lufs.left + 0.01);
}

function expectReadingsFitted(geometry: DockGeometry): void {
    expect(geometry.lufs.readout.height).toBeGreaterThan(0);
    expect(geometry.lufs.label.height).toBeGreaterThan(0);
    expect(geometry.lufs.canvas.height).toBeGreaterThan(0);
    expect(geometry.phase.meter.height).toBeGreaterThan(0);
    expect(geometry.phase.meter.height, 'Phase Correlation meter usable height').toBeGreaterThanOrEqual(20);

    expectInside(geometry.lufs.readout, geometry.lufs.card, 'LUFS numeric readout in its card');
    expectInside(geometry.lufs.readout, geometry.lufs.body, 'LUFS numeric readout in its recess');
    expectInside(geometry.lufs.label, geometry.lufs.card, 'LUFS integrated label in its card');
    expectInside(geometry.lufs.label, geometry.lufs.body, 'LUFS integrated label in its recess');
    expectInside(geometry.lufs.canvas, geometry.lufs.card, 'LUFS canvas in its card');
    expectInside(geometry.lufs.canvas, geometry.lufs.body, 'LUFS canvas in its recess');
    expectInside(geometry.phase.meter, geometry.phase.card, 'Phase Correlation meter in Stereo card');
    expectInside(geometry.phase.meter, geometry.phase.body, 'Phase Correlation meter in its recess');
    expectInside(geometry.phase.canvas, geometry.phase.card, 'Phase Correlation canvas in Stereo card');
    expectInside(geometry.phase.canvas, geometry.phase.body, 'Phase Correlation canvas in its recess');

    expect(geometry.lufs.canvas.height, 'LUFS canvas usable height').toBeGreaterThanOrEqual(40);
    expect(geometry.lufs.canvasAttrWidth, 'LUFS canvas backing-store width').toBe(
        Math.round(geometry.lufs.canvas.width * geometry.dpr)
    );
    expect(geometry.lufs.canvasAttrHeight, 'LUFS canvas backing-store height').toBe(
        Math.round(geometry.lufs.canvas.height * geometry.dpr)
    );
    expect(geometry.lufs.readoutLineCount, 'LUFS numeric readout line count').toBe(1);
    expect(geometry.lufs.readout.height, 'LUFS numeric readout single-line height').toBeLessThan(20);
    expect(geometry.lufs.readoutRowScrollWidth, 'LUFS readout row scroll width').toBeLessThanOrEqual(
        geometry.lufs.readoutRowClientWidth
    );
    expectInside(geometry.lufs.readout, geometry.lufs.readoutRow, 'LUFS numeric readout in its row');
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

async function openAnalysisDock(page: Page): Promise<void> {
    await page.setViewportSize({ width: 1500, height: 940 });
    await setupWorkspace(page);
    await launch_from_template({ page, template_name: /EDM/i });
    await wait_for_workspace_ready(page);

    await ensureTogglePressed(page, 'toggle-browser');
    await ensureTogglePressed(page, 'toggle-inspector');
    await ensureTogglePressed(page, 'toggle-bottom-dock');
    await select_dock_tab(page, 'Analysis');

    await expect(page.getByRole('heading', { name: 'LUFS', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Stereo', exact: true })).toBeVisible();
    await expect.poll(async () => (await readDockGeometry(page)).lufs.canvas.height).toBeGreaterThan(0);
    await expect.poll(async () => (await readDockGeometry(page)).phase.canvas.height).toBeGreaterThan(0);
}

async function resizeAndRestoreDock(page: Page): Promise<DockGeometry> {
    const initial = await readDockGeometry(page);
    expectOneRowFit(initial);
    expectReadingsFitted(initial);

    const separator = page.getByRole('separator', { name: 'Resize mixer panel' });
    await expect(separator).toBeVisible();

    await dragDockEdge(page, 60);
    await expect.poll(async () => (await readDockGeometry(page)).dockHeight).toBeGreaterThan(initial.dockHeight);
    const enlarged = await readDockGeometry(page);
    expectOneRowFit(enlarged);
    expectReadingsFitted(enlarged);
    expect(enlarged.lufs.card.height).toBeGreaterThan(initial.lufs.card.height);

    await separator.focus();
    let smaller = enlarged;
    let presses = 0;
    while (presses < 30 && smaller.scroll.scrollHeight <= smaller.scroll.clientHeight) {
        const previousHeight = smaller.dockHeight;
        await separator.press('ArrowDown');
        await expect.poll(async () => (await readDockGeometry(page)).dockHeight).toBeLessThan(previousHeight);
        smaller = await readDockGeometry(page);
        presses += 1;
    }
    expect(presses, 'ArrowDown presses before one-row min-height starts scrolling').toBeLessThan(30);
    expect(smaller.scroll.scrollHeight).toBeGreaterThan(smaller.scroll.clientHeight);
    expectReadingsFitted(smaller);

    for (let step = 0; step < presses; step += 1) {
        await separator.press('ArrowUp');
    }
    await expect.poll(async () => (await readDockGeometry(page)).dockHeight).toBe(enlarged.dockHeight);
    const dockViewport = page.locator('#bottom-dock-tabpanel [data-slot="scroll-area-viewport"]');
    await dockViewport.evaluate((element) => {
        element.scrollTop = 0;
    });
    const restored = await readDockGeometry(page);
    expectOneRowFit(restored);
    expectReadingsFitted(restored);
    return restored;
}

async function verifyNarrowTwoRowWrapAndRestore(page: Page): Promise<void> {
    await page.setViewportSize({ width: 1200, height: 940 });
    await expect
        .poll(async () => {
            const current = await readDockGeometry(page);
            return current.cards.stereo.top >= current.cards.spectrum.bottom - 1;
        })
        .toBe(true);

    const narrow = await readDockGeometry(page);
    const row1Top = narrow.cards.spectrum.top;
    const row2Top = narrow.cards.stereo.top;
    expect(Math.abs(narrow.cards.oscilloscope.top - row1Top)).toBeLessThanOrEqual(1);
    expect(Math.abs(narrow.cards.spectrogram.top - row1Top)).toBeLessThanOrEqual(1);
    expect(Math.abs(narrow.cards.lufs.top - row2Top)).toBeLessThanOrEqual(1);
    expect(row2Top).toBeGreaterThanOrEqual(narrow.cards.spectrum.bottom - 1);
    expect(narrow.scroll.scrollHeight).toBeGreaterThan(narrow.scroll.clientHeight);

    const dockViewport = page.locator('#bottom-dock-tabpanel [data-slot="scroll-area-viewport"]');
    await dockViewport.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
    });
    const scrolled = await readDockGeometry(page);
    expectInside(scrolled.cards.stereo, scrolled.scroll.viewport, 'Stereo card in scrolled narrow dock viewport');
    expectInside(scrolled.cards.lufs, scrolled.scroll.viewport, 'LUFS card in scrolled narrow dock viewport');
    expectReadingsFitted(scrolled);

    await page.setViewportSize({ width: 1500, height: 940 });
    await expect.poll(async () => (await readDockGeometry(page)).scroll.contentFits).toBe(true);
    await dockViewport.evaluate((element) => {
        element.scrollTop = 0;
    });
}

async function addAudioTrackAndImportTone(page: Page): Promise<string> {
    const beforeIds = await page.evaluate(async (entry) => {
        const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
        return (arrangement.trackStore.value?.tracks ?? []).map((track) => track.id);
    }, ENTRY);

    await page.keyboard.press(`${MOD}+k`);
    const input = page.getByTestId('command-palette-input');
    await input.fill('Add Audio Track');
    await page.getByRole('option', { name: 'Add Audio Track' }).waitFor({ state: 'visible' });
    await input.press('Enter');

    await expect
        .poll(async () =>
            page.evaluate(async (entry) => {
                const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
                return (arrangement.trackStore.value?.tracks ?? []).length;
            }, ENTRY)
        )
        .toBe(beforeIds.length + 1);

    const trackId = await page.evaluate(
        async ({ entry, beforeIds: existingIds }) => {
            const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
            const added = (arrangement.trackStore.value?.tracks ?? []).find(
                (track) => track.kind === 'audio' && !existingIds.includes(track.id)
            );
            if (!added) {
                throw new Error('Added audio track is missing from the track store');
            }
            return added.id;
        },
        { entry: ENTRY, beforeIds }
    );

    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    const row = trackList.locator(`[role="row"][data-track-id="${trackId}"]`);
    await row.scrollIntoViewIfNeeded();
    await row.click({ button: 'right' });
    await page.getByRole('menu').waitFor({ state: 'visible' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    await (
        await chooser
    ).setFiles({
        name: 'analysis-lufs-tone.wav',
        mimeType: 'audio/wav',
        buffer: buildSineWav(8),
    });

    await expect
        .poll(async () =>
            page.evaluate(
                async ({ entry, trackId: addedTrackId }) => {
                    const { arrangement, audio, crdt }: typeof import('./persistedHydrationEntry') = await import(
                        entry
                    );
                    const track = arrangement.trackStore.value?.tracks.find(
                        (candidate) => candidate.id === addedTrackId
                    );
                    const clip = track?.clips.find((candidate) => candidate.type === 'audio');
                    const raw = crdt.getCrdtDoc<{ tracks: NonNullable<typeof arrangement.trackStore.value> }>('root');
                    return Boolean(
                        clip?.audioBufferId &&
                        raw?.tracks.tracks
                            .find((item) => item.id === addedTrackId)
                            ?.clips.some((item) => item.id === clip.id) &&
                        audio.getCachedAudioBuffer({ bufferId: clip.audioBufferId })
                    );
                },
                { entry: ENTRY, trackId }
            )
        )
        .toBe(true);
    return trackId;
}

async function playMeasuredLoudness(page: Page): Promise<void> {
    await addAudioTrackAndImportTone(page);

    const lufsCanvas = page.locator('#bottom-dock-tabpanel canvas[aria-label^="LUFS:"]');
    await page.getByTestId('transport-play').click();
    await expect
        .poll(async () => /Integrated -?\d+\.\d+/.test((await lufsCanvas.getAttribute('aria-label')) ?? ''), {
            timeout: 30_000,
        })
        .toBe(true);

    const playing = await readDockGeometry(page);
    const integrated = /Integrated (-?\d+\.\d+)/.exec(playing.lufs.ariaLabel)?.[1];
    if (!integrated) {
        throw new Error(`No finite integrated LUFS reading: ${playing.lufs.ariaLabel}`);
    }
    expect(playing.lufs.readoutText, 'visible integrated LUFS readout').toBe(`${integrated} LUFS`);
    expect(playing.lufs.readoutLineCount, 'playing LUFS readout line count').toBe(1);
    expect(playing.lufs.readoutRowScrollWidth, 'playing LUFS readout row scroll width').toBeLessThanOrEqual(
        playing.lufs.readoutRowClientWidth
    );
    expectReadingsFitted(playing);
    await test.info().attach('analysis-dock-playing-geometry.json', {
        contentType: 'application/json',
        body: JSON.stringify(playing, null, 2),
    });

    await page.getByTestId('transport-stop').click();
    await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Play');
}

test('LUFS and Phase Correlation readings stay inside their recesses across dock sizes', async ({ page }) => {
    test.setTimeout(240_000);
    await openAnalysisDock(page);

    const geometry = await resizeAndRestoreDock(page);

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

    // Below 900px dock width, the five columns wrap to two scrollable rows
    // while keeping LUFS and Phase Correlation inside their recesses.
    await verifyNarrowTwoRowWrapAndRestore(page);

    // A real audio clip drives the meter out of its silence floor so the
    // wider measured "-NN.N LUFS" value goes through the same layout.
    await playMeasuredLoudness(page);
});
