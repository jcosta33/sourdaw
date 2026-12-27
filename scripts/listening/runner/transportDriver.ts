import { HarnessError } from './harnessError';
import { parsePlayheadBeat } from './playheadText';
import { beatForX, fitCalibration, xForBeat, type RulerCalibration, type RulerReading } from './rulerCalibration';

import type { Locator, Page } from 'playwright';

const UI_TIMEOUT_MS = 15_000;
const READOUT_SETTLE_MS = 200;
/** A click lands within a pixel of the target; the ruler is a few pixels per beat when the project fits. */
export const SEEK_TOLERANCE_BEATS = 0.5;

function playbackGroup(page: Page): Locator {
    return page.getByRole('group', { name: 'Playback controls', exact: true });
}

function pause(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function readPlayheadBeat(page: Page): Promise<number> {
    const text = (await page.getByTestId('transport-playhead').textContent({ timeout: UI_TIMEOUT_MS })) ?? '';
    const beat = parsePlayheadBeat(text);
    if (beat === null) {
        throw new HarnessError(`The playhead readout "${text}" is not in bars.beats.ticks form.`);
    }
    return beat;
}

export async function isPlaying(page: Page): Promise<boolean> {
    return (await playbackGroup(page).getByRole('button', { name: 'Pause', exact: true }).count()) > 0;
}

export async function pressPlay(page: Page): Promise<void> {
    if (await isPlaying(page)) {
        return;
    }
    await page.getByTestId('transport-play').click({ timeout: UI_TIMEOUT_MS });
    await playbackGroup(page).getByRole('button', { name: 'Pause', exact: true }).waitFor({ timeout: UI_TIMEOUT_MS });
}

/** Stop resets the playhead to the start. */
export async function pressStop(page: Page): Promise<void> {
    await page.getByTestId('transport-stop').click({ timeout: UI_TIMEOUT_MS });
    await playbackGroup(page).getByRole('button', { name: 'Play', exact: true }).waitFor({ timeout: UI_TIMEOUT_MS });
}

export async function setLoopEnabled(page: Page, enabled: boolean): Promise<void> {
    const toggle = page.getByTestId('transport-loop');
    const pressed = (await toggle.getAttribute('aria-pressed', { timeout: UI_TIMEOUT_MS })) === 'true';
    if (pressed !== enabled) {
        await toggle.click({ timeout: UI_TIMEOUT_MS });
    }
    const after = (await toggle.getAttribute('aria-pressed', { timeout: UI_TIMEOUT_MS })) === 'true';
    if (after !== enabled) {
        throw new HarnessError(`The loop toggle did not turn ${enabled ? 'on' : 'off'}.`);
    }
}

/** Fits the project to the ruler so every bar the scenarios need has a pixel; run once, before calibrating. */
export async function zoomToFit(page: Page): Promise<void> {
    await page.keyboard.press('Meta+K');
    const input = page.getByTestId('command-palette-input');
    await input.fill('Zoom to Fit', { timeout: UI_TIMEOUT_MS });
    await page
        .getByRole('option', { name: /Zoom to Fit/iu })
        .first()
        .waitFor({ timeout: UI_TIMEOUT_MS });
    await input.press('Enter');
    await pause(500);
}

type RulerBox = { locator: Locator; left: number; top: number; width: number; height: number };

async function rulerBox(page: Page): Promise<RulerBox> {
    const locator = page.getByLabel('Beat ruler', { exact: true });
    const box = await locator.boundingBox({ timeout: UI_TIMEOUT_MS });
    if (box === null) {
        throw new HarnessError('The Beat ruler has no layout box.');
    }
    return { locator, left: box.x, top: box.y, width: box.width, height: box.height };
}

async function clickRulerAt(page: Page, ruler: RulerBox, x: number): Promise<number> {
    await ruler.locator.click({ position: { x, y: ruler.height / 2 }, timeout: UI_TIMEOUT_MS });
    await pause(READOUT_SETTLE_MS);
    return readPlayheadBeat(page);
}

export type CalibrationRecord = RulerCalibration & { readings: RulerReading[]; rulerWidth: number };

/** Two probe clicks fit beat = offset + x * beatsPerPixel. The transport must be stopped. */
export async function calibrateRuler(page: Page): Promise<CalibrationRecord> {
    const ruler = await rulerBox(page);
    const probes = [ruler.width * 0.2, ruler.width * 0.8];
    const readings: RulerReading[] = [];
    for (const x of probes) {
        readings.push({ x, beat: await clickRulerAt(page, ruler, x) });
    }
    const [first, second] = readings;
    if (first === undefined || second === undefined) {
        throw new HarnessError('Ruler calibration produced no readings.');
    }
    return { ...fitCalibration(first, second), readings, rulerWidth: ruler.width };
}

export type SeekResult = { requestedBeat: number; observedBeat: number; x: number; recalibrated: boolean };

function describeSeek(requested: number, observed: number, x: number): string {
    return `requested beat ${requested}, clicked x ${x.toFixed(1)}, playhead read beat ${observed.toFixed(3)}`;
}

/** Seeks by clicking the ruler at the calibrated pixel, verifies by the readout, and retries once after recalibrating. */
export async function seekToBeat(
    page: Page,
    state: { calibration: CalibrationRecord },
    beat: number
): Promise<SeekResult> {
    const ruler = await rulerBox(page);
    const attempts: string[] = [];
    for (const recalibrated of [false, true]) {
        if (recalibrated) {
            state.calibration = await calibrateRuler(page);
        }
        const x = xForBeat(state.calibration, beat);
        if (x < 0 || x > ruler.width) {
            throw new HarnessError(`Beat ${beat} is outside the ruler (x ${x.toFixed(1)} of ${ruler.width}).`);
        }
        const observed = await clickRulerAt(page, ruler, x);
        attempts.push(describeSeek(beat, observed, x));
        if (Math.abs(observed - beat) <= SEEK_TOLERANCE_BEATS) {
            return { requestedBeat: beat, observedBeat: observed, x, recalibrated };
        }
    }
    throw new HarnessError(`Seeking missed twice: ${attempts.join('; ')}.`);
}

/** Shift+drag across the ruler from `startX` to `endX`, committed on mouse-up. */
export async function dragLoopOnRuler(page: Page, startX: number, endX: number): Promise<void> {
    const ruler = await rulerBox(page);
    const y = ruler.top + ruler.height / 2;
    await page.keyboard.down('Shift');
    try {
        await page.mouse.move(ruler.left + startX, y);
        await page.mouse.down();
        await page.mouse.move(ruler.left + (startX + endX) / 2, y, { steps: 12 });
        await page.mouse.move(ruler.left + endX, y, { steps: 12 });
        await page.mouse.up();
    } finally {
        await page.keyboard.up('Shift');
    }
    await pause(READOUT_SETTLE_MS);
}

/** What `beatForX` says the ruler shows at `x`; used to log the calibrated span. */
export function describeSpan(calibration: RulerCalibration, width: number): string {
    return `${beatForX(calibration, 0).toFixed(2)}..${beatForX(calibration, width).toFixed(2)} beats over ${width.toFixed(0)} px`;
}
