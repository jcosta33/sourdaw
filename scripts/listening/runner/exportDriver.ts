import { existsSync, statSync } from 'node:fs';

import { HarnessError, logIgnored } from './harnessError';
import { parseLoopRegionLabel } from './playheadText';

import type { ElectronApplication, Locator, Page } from 'playwright';

const UI_TIMEOUT_MS = 15_000;
export const EXPORT_NO_PROGRESS_MS = 3 * 60_000;
const STALL_EXCERPT_CHARS = 200;
const POLL_MS = 500;
const HEARTBEAT_MS = 30_000;
const ORIGINAL_SAVE_KEY = '__listeningOriginalShowSaveDialog';

export type ExportChoices = {
    mode: 'mixdown';
    range: 'song' | 'loop';
    formats: string;
    sampleRate: string;
    bitDepth: string;
    loudness: string;
    dither: string;
    tail: string;
};

function exportDialog(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Export audio' });
}

export async function openExportDialog(page: Page): Promise<Locator> {
    const dialog = exportDialog(page);
    if (!(await dialog.isVisible())) {
        await page.keyboard.press('Meta+Shift+E');
    }
    await dialog.waitFor({ state: 'visible', timeout: UI_TIMEOUT_MS });
    return dialog;
}

/** Cancel before an export, Close once it finished (the footer swaps the button). */
export async function cancelExportDialog(page: Page): Promise<void> {
    const dialog = exportDialog(page);
    const cancel = page.getByTestId('export-cancel');
    if ((await cancel.count()) > 0) {
        await cancel.click({ timeout: UI_TIMEOUT_MS });
    } else {
        await dialog.getByRole('button', { name: 'Close', exact: true }).click({ timeout: UI_TIMEOUT_MS });
    }
    await dialog.waitFor({ state: 'hidden', timeout: UI_TIMEOUT_MS });
}

/** The part of a dialog locator the loop region is read through. */
export type LoopRegionSource = {
    getByRole: (role: 'radiogroup' | 'radio', options: { name: string | RegExp }) => LoopRegionSource;
    getAttribute: (name: string, options: { timeout: number }) => Promise<string | null>;
};

/** Reads the loop beats from the accessible name of the dialog's loop range, or null while no loop is set. */
export async function readLoopRegionOffer(
    dialog: LoopRegionSource
): Promise<{ startBeat: number; endBeat: number } | null> {
    const label = await dialog
        .getByRole('radiogroup', { name: 'Render range' })
        .getByRole('radio', { name: /^Loop region/u })
        .getAttribute('aria-label', { timeout: UI_TIMEOUT_MS });
    return parseLoopRegionLabel(label ?? '');
}

/** The loop beats the dialog offers, which is how a loop set on the ruler is verified. */
export async function readExportedLoopRegion(page: Page): Promise<{ startBeat: number; endBeat: number } | null> {
    const dialog = await openExportDialog(page);
    try {
        return await readLoopRegionOffer(dialog);
    } finally {
        await cancelExportDialog(page);
    }
}

async function clickIfAvailable(dialog: Locator, name: string | RegExp): Promise<string | null> {
    const button = dialog.getByRole('button', { name, exact: typeof name === 'string' });
    if ((await button.count()) === 0) {
        return null;
    }
    await button.first().click({ timeout: UI_TIMEOUT_MS });
    return typeof name === 'string' ? name : name.source;
}

async function clickRequired(dialog: Locator, name: string): Promise<string> {
    const clicked = await clickIfAvailable(dialog, name);
    if (clicked === null) {
        throw new HarnessError(`The export dialog has no "${name}" control.`);
    }
    return clicked;
}

async function selectOnlyWav(dialog: Locator): Promise<void> {
    const formats = dialog.locator('[data-testid^="export-format-"]');
    for (const index of Array.from({ length: await formats.count() }, (_, position) => position)) {
        const format = formats.nth(index);
        const id = (await format.getAttribute('data-testid')) ?? '';
        const checked = (await format.getAttribute('aria-checked')) === 'true';
        if (checked !== (id === 'export-format-wav')) {
            await format.click({ timeout: UI_TIMEOUT_MS });
        }
    }
    const state = await Promise.all(
        (await formats.all()).map(async (format) => [
            (await format.getAttribute('data-testid')) ?? '',
            (await format.getAttribute('aria-checked')) === 'true',
        ])
    );
    const active = state.filter(([, checked]) => checked).map(([id]) => id);
    if (active.length !== 1 || active[0] !== 'export-format-wav') {
        throw new HarnessError(`Expected only WAV checked, found: ${active.join(', ') || 'none'}.`);
    }
}

async function chooseRange(dialog: Locator, range: ExportChoices['range']): Promise<void> {
    const name = range === 'song' ? /^Whole project/u : /^Loop region \(beat/u;
    const radio = dialog.getByRole('radio', { name });
    await radio.check({ timeout: UI_TIMEOUT_MS });
}

/** Applies the fixed export settings and returns what was chosen, for the run record. */
export async function configureExport(dialog: Locator, range: ExportChoices['range']): Promise<ExportChoices> {
    await dialog.getByTestId('export-mode-mixdown').click({ timeout: UI_TIMEOUT_MS });
    await chooseRange(dialog, range);
    await selectOnlyWav(dialog);
    const sampleRate = await clickRequired(dialog, '48.0k');
    const bitDepth = (await clickIfAvailable(dialog, '32-bit')) ?? (await clickRequired(dialog, '24-bit'));
    const loudness = await clickRequired(dialog, 'As mixed');
    const dither = await clickRequired(dialog, 'Off');
    return { mode: 'mixdown', range, formats: 'wav', sampleRate, bitDepth, loudness, dither, tail: 'Auto-detect' };
}

/** Routes the next native save dialog to `target` and returns a restore function. */
export async function stubSaveDialog(app: ElectronApplication, target: string): Promise<() => Promise<void>> {
    await app.evaluate(
        ({ dialog }, { path, key }) => {
            Reflect.set(globalThis, key, Reflect.get(dialog, 'showSaveDialog'));
            Reflect.set(dialog, 'showSaveDialog', () => Promise.resolve({ canceled: false, filePath: path }));
        },
        { path: target, key: ORIGINAL_SAVE_KEY }
    );
    return async () => {
        await app.evaluate(({ dialog }, key) => {
            Reflect.set(dialog, 'showSaveDialog', Reflect.get(globalThis, key));
        }, ORIGINAL_SAVE_KEY);
    };
}

/** The dialog's progress bar value and status line, for the heartbeat; never used to decide the outcome. */
async function describeExportProgress(dialog: Locator, text: string): Promise<string> {
    // One read of the dialog's current DOM, so a bar removed as the export finishes reads as absent
    // instead of failing a second lookup or waiting out Playwright's default timeout.
    const value = await dialog.evaluate(
        (element) => element.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow') ?? null,
        undefined,
        { timeout: UI_TIMEOUT_MS }
    );
    // Only the status slot's phrases: the dialog title also starts with "Export".
    const status = /(Rendering [^…]{0,40}…|Export (?:complete|failed)\.)/u.exec(text)?.[1] ?? 'no status line';
    return `${value === null ? 'no progress bar' : `${value}%`}, "${status}"`;
}

export type ExportProgress = { text: string; changedAtMs: number };

export type ExportVerdict =
    | { kind: 'complete' }
    | { kind: 'failed'; message: string }
    | { kind: 'stalled'; message: string }
    | { kind: 'waiting'; progress: ExportProgress };

/**
 * Decides what one poll of the export dialog means. The product's segmented render has no
 * total time cap and aborts only on no progress, so the harness matches it: aborting an export
 * that is still progressing is the failure mode, and a total cap cannot separate a slow export
 * from a wedged one. The dialog text (percentages, phase labels) changes while the export
 * advances, so only text that stays unchanged for `EXPORT_NO_PROGRESS_MS` counts as a stall.
 */
export function judgeExportText(text: string, previous: ExportProgress, nowMs: number): ExportVerdict {
    const failure = /Export failed\.(.{0,300})/u.exec(text);
    if (failure !== null) {
        return { kind: 'failed', message: `The export failed: ${failure[1] ?? ''}` };
    }
    if (/Export complete\./u.test(text)) {
        return { kind: 'complete' };
    }
    const progress = text === previous.text ? previous : { text, changedAtMs: nowMs };
    if (nowMs - progress.changedAtMs > EXPORT_NO_PROGRESS_MS) {
        return {
            kind: 'stalled',
            message: `The export made no progress for ${EXPORT_NO_PROGRESS_MS / 1000} s. Last dialog text: ${text.slice(0, STALL_EXCERPT_CHARS)}`,
        };
    }
    return { kind: 'waiting', progress };
}

export async function waitForExportOutcome(dialog: Locator, note: (line: string) => void): Promise<void> {
    const startedAt = Date.now();
    let nextHeartbeat = startedAt + HEARTBEAT_MS;
    let progress: ExportProgress = { text: '', changedAtMs: startedAt };
    for (;;) {
        const text = (await dialog.textContent({ timeout: UI_TIMEOUT_MS })) ?? '';
        const verdict = judgeExportText(text, progress, Date.now());
        if (verdict.kind === 'complete') {
            return;
        }
        if (verdict.kind === 'failed' || verdict.kind === 'stalled') {
            throw new HarnessError(verdict.message);
        }
        progress = verdict.progress;
        // After the outcome checks, so the heartbeat never runs once the export has finished.
        if (Date.now() >= nextHeartbeat) {
            nextHeartbeat += HEARTBEAT_MS;
            try {
                note(
                    `${((Date.now() - startedAt) / 1000).toFixed(0)} s: ${await describeExportProgress(dialog, text)}`
                );
            } catch (error) {
                logIgnored('export heartbeat')(error);
            }
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
}

export type ExportRecord = { choices: ExportChoices; path: string; bytes: number };

/** Runs one mixdown export of `range` to exactly `target` (inside the run directory). */
export async function runExport(
    page: Page,
    app: ElectronApplication,
    target: string,
    range: ExportChoices['range'],
    note: (line: string) => void
): Promise<ExportRecord> {
    const dialog = await openExportDialog(page);
    const choices = await configureExport(dialog, range);
    const restore = await stubSaveDialog(app, target);
    try {
        await page.getByTestId('export-start').click({ timeout: UI_TIMEOUT_MS });
        await waitForExportOutcome(dialog, note);
    } finally {
        await restore();
    }
    if (!existsSync(target) || statSync(target).size === 0) {
        throw new HarnessError(`The export reported success but ${target} is missing or empty.`);
    }
    await cancelExportDialog(page);
    return { choices, path: target, bytes: statSync(target).size };
}
