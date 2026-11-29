import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

import { errors, type Locator, type Page } from 'playwright';

import { deviceEditor, devicesNamed } from './desktopEditorFamilyDrive.ts';
import { renderedPlayheadBeat } from './desktopEditorWorkspaceEvidence.ts';
import { launchEditorSession, quitEditorSession, readyWorkspace } from './desktopFermenterDrive.ts';
import {
    measureSignalWindow,
    type AuditionObservations,
    type AuditionOperationFailure,
    type AuditionTrial,
} from './desktopGrandBouleAuditionEvidence.ts';
import { captureAdmissionFailure, captureBlackHole, captureReadFailure } from './desktopGrandBouleCapture.ts';
import { STEP_TIMEOUT_MS, step } from './packagedAppSession.ts';

const DEVICE = 'BlackHole 2ch';
function audio(args: string[]): string {
    return execFileSync('SwitchAudioSource', args, { encoding: 'utf8', timeout: 5000 }).replace(/\r?\n$/u, '');
}
type AudioCommand = (args: string[]) => string;

export function assertBlackHoleInput(run: AudioCommand = audio): void {
    assert.equal(run(['-c', '-t', 'input']), DEVICE);
}

export function blackHoleCaptureAllowsHiddenDefault(
    run: AudioCommand = audio,
    runnerEnvironment = process.env.RUNNER_ENVIRONMENT
): boolean {
    // GitHub-hosted macOS VMs have no attachable physical microphone.
    let isolated = false;
    if (runnerEnvironment === 'github-hosted') {
        try {
            isolated = run(['-a', '-t', 'input']) === DEVICE;
        } catch {
            // Without the input inventory, only a visible BlackHole ID can be used.
            isolated = false;
        }
    }
    assertBlackHoleInput(run);
    return isolated;
}

export function cardDeviceId(testId: string | null): string {
    const deviceId = (testId ?? '').match(/^device-card-([a-zA-Z0-9_-]{1,80})$/u)?.[1];
    assert(deviceId, 'missing generated Grand Boule device identity');
    return deviceId;
}

async function until(read: () => Promise<boolean>): Promise<void> {
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    while (!(await read())) {
        assert(Date.now() < deadline, 'rendered audition witness timed out');
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}
async function text(locator: Locator, expected: string): Promise<void> {
    await until(async () => (await locator.textContent()) === expected);
}
async function fixture(page: Page, observations: AuditionObservations): Promise<Locator> {
    const browser = page.getByRole('complementary', { name: 'Browser panel', exact: true });
    const playback = page.getByRole('group', { name: 'Playback controls', exact: true });
    await readyWorkspace(page, browser, playback);
    await browser.getByRole('tab', { name: 'Instruments', exact: true }).click();
    await browser.getByRole('button', { name: /^Grand Boule\b/u }).click();
    const editor = deviceEditor(page, 'Grand Boule');
    await editor.waitFor({ state: 'visible' });
    const selected = page
        .getByRole('grid', { name: 'Track list', exact: true })
        .locator('[data-track-id][aria-selected="true"]');
    observations.trackId = await selected.getAttribute('data-track-id');
    const card = devicesNamed(page.getByRole('complementary', { name: 'Inspector panel', exact: true }), 'Grand Boule');
    observations.deviceId = cardDeviceId(await card.getAttribute('data-testid'));
    await editor.getByRole('button', { name: 'Close Grand Boule', exact: true }).press('Enter');
    await editor.waitFor({ state: 'detached' });
    const timeline = page.getByLabel('Timeline editor surface', { exact: true });
    // Fresh one-track timeline; create at beat zero and open the actual clip.
    const trackBox = await selected.boundingBox();
    const timelineBox = await timeline.boundingBox();
    assert(trackBox && timelineBox);
    const trackY = trackBox.y + trackBox.height / 2 - timelineBox.y;
    assert(trackY > 0 && trackY < timelineBox.height);
    await timeline.click({ button: 'right', position: { x: 4, y: trackY } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await timeline.click({ position: { x: 4, y: trackY } });
    const trim = page.getByRole('slider', { name: 'Trim clip end', exact: true });
    await trim.press('End');
    assert(Number(await trim.getAttribute('aria-valuenow')) >= 256);
    await timeline.dblclick({ position: { x: 4, y: trackY } });
    const roll = page.getByLabel('Piano roll editor', { exact: true });
    await roll.waitFor({ state: 'visible' });
    const paint = page.getByRole('button', { name: 'Toggle paint mode', exact: true });
    assert.equal(await paint.getAttribute('aria-pressed'), 'false');
    const hover = page.getByRole('button', { name: 'Toggle note hover preview', exact: true });
    if ((await hover.getAttribute('aria-pressed')) === 'true') {
        await hover.click();
    }
    const snap = page.getByRole('button', { name: '1/4', exact: true });
    await snap.click();
    assert.equal(await snap.getAttribute('aria-pressed'), 'true');
    const zoom = page.getByRole('slider', { name: 'Horizontal zoom', exact: true });
    await zoom.press('Home');
    await zoom.press('ArrowRight');
    assert.equal(await zoom.getAttribute('aria-valuenow'), '50');
    const count = page.getByTestId('selected-clip-note-count');
    await text(count, '0 notes');
    // The DOM pitch rail supplies the y coordinate; no project-store write or injected note.
    const rail = page.getByText('A3', { exact: true });
    await rail.scrollIntoViewIfNeeded();
    const row = await rail.boundingBox();
    const canvas = await roll.boundingBox();
    assert(row && canvas);
    const y = row.y + row.height / 2;
    const startX = canvas.x + 3;
    assert(await roll.evaluate((el, p) => document.elementFromPoint(p.x, p.y) === el, { x: startX, y }));
    await paint.click();
    await page.mouse.click(startX, y);
    await text(count, '1 note');
    await paint.click();
    // Fifty-percent zoom gives 20 CSS pixels per beat; both resize points must hit the real canvas.
    for (const x of [canvas.x + 18, canvas.x + 318]) {
        assert(
            await roll.evaluate((element, point) => document.elementFromPoint(point.x, point.y) === element, { x, y })
        );
    }
    await page.mouse.move(canvas.x + 18, y);
    await page.mouse.down();
    try {
        await page.mouse.move(canvas.x + 318, y, { steps: 8 });
    } finally {
        await page.mouse.up();
    }
    await text(count, '1 note');
    // Sustained A3 admission below independently checks the edited duration in actual output.
    await page
        .getByRole('complementary', { name: 'Inspector panel', exact: true })
        .getByRole('button', { name: 'Back to track', exact: true })
        .click();
    await card
        .and(page.getByTestId(`device-card-${observations.deviceId}`))
        .getByText('Grand Boule', { exact: true })
        .click();
    await editor.waitFor({ state: 'visible' });
    await editor.getByRole('button', { name: 'Piano keyboard', exact: true }).click();
    await editor.getByLabel('Grand Boule interactive piano', { exact: true }).waitFor({ state: 'visible' });
    return card;
}

type Capture = Awaited<ReturnType<typeof captureBlackHole>>;

class CaptureReadError extends Error {}

function auditionErrorClass(error: unknown): AuditionOperationFailure['error'] {
    if (error instanceof CaptureReadError) {
        return 'capture-read';
    }
    if (error instanceof errors.TimeoutError) {
        return 'playwright-timeout';
    }
    if (error instanceof assert.AssertionError) {
        return 'assertion';
    }
    return 'unexpected';
}

function createAuditionTrace(observations: AuditionObservations) {
    let trial: AuditionOperationFailure['trial'] = null;
    let current: Omit<AuditionOperationFailure, 'error'> | null = null;
    return {
        trial(kind: AuditionOperationFailure['trial']): void {
            trial = kind;
        },
        mark(
            operation: AuditionOperationFailure['operation'],
            signal: AuditionOperationFailure['signal'] = null
        ): void {
            current = {
                trial,
                operation,
                signal: signal && Number.isFinite(signal.measured) && Number.isFinite(signal.threshold) ? signal : null,
            };
        },
        recordFirst(error: unknown): void {
            if (current !== null) {
                observations.operationFailure ??= { ...current, error: auditionErrorClass(error) };
            }
        },
    };
}
type AuditionTrace = ReturnType<typeof createAuditionTrace>;

async function sampleOutput(observer: Capture, observations: AuditionObservations, start = 0, count = 32768) {
    try {
        return measureSignalWindow(
            await observer.evaluate((c, window) => c.sample(window.start, window.count), { start, count })
        );
    } catch (error) {
        const failure = captureReadFailure(error);
        if (!failure) {
            throw error;
        }
        observations.unavailable = failure;
        throw new CaptureReadError(failure);
    }
}

async function heldTrial(
    page: Page,
    observer: Capture,
    observations: AuditionObservations,
    kind: AuditionTrial['kind'],
    sentinel: AuditionTrial['scheduled'],
    trace: AuditionTrace
): Promise<AuditionTrial> {
    const editor = deviceEditor(page, 'Grand Boule');
    const beat = async () => renderedPlayheadBeat((await page.getByTestId('transport-playhead').textContent()) ?? '');
    const piano = editor.getByLabel('Grand Boule interactive piano', { exact: true });
    trace.mark('piano-hit-target');
    const box = await piano.boundingBox();
    assert(box);
    const p = { x: box.x + box.width * 0.461077, y: box.y + box.height * 0.81472 };
    assert(await piano.evaluate((el, point) => document.elementFromPoint(point.x, point.y) === el, p));
    trace.mark('pointer-down');
    const press = await piano.evaluateHandle((element, receiver) => {
        const witness: { frame: number | null } = { frame: null };
        const listener = (): void => {
            witness.frame = receiver.frame();
        };
        element.addEventListener('pointerdown', listener, { capture: true, once: true });
        return {
            read: () => witness.frame,
            cleanup: () => element.removeEventListener('pointerdown', listener, true),
        };
    }, observer);
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    try {
        trace.mark('read-press-frame');
        const pressFrame = await press.evaluate((w) => w.read());
        assert(pressFrame !== null);
        trace.mark('preview-status');
        await editor
            .getByRole('status')
            .filter({ hasText: /Playing .*C4/u })
            .waitFor({ state: 'attached' });
        trace.mark('read-carrier');
        const nativeBefore =
            (await page.locator('span[title^="Engine: "]').getAttribute('title'))?.startsWith(
                'Engine: native running'
            ) === true;
        trace.mark('read-positive');
        const positive = await sampleOutput(observer, observations, pressFrame + 4096);
        trace.mark('read-playhead');
        const before = await beat();
        if (kind === 'release') {
            trace.mark('release-preview');
            await page.mouse.up();
        }
        if (kind === 'close') {
            trace.mark('close-editor');
            await editor.getByRole('button', { name: 'Close Grand Boule', exact: true }).press('Enter');
            await editor.waitFor({ state: 'detached' });
        }
        trace.mark('read-action-frame');
        const actionFrame = await observer.evaluate((c) => c.frame());
        trace.mark('read-late');
        const late = await sampleOutput(observer, observations, positive.endFrame, 98304);
        trace.mark('read-playhead');
        const after = await beat();
        let nativeCarrier = false;
        if (nativeBefore) {
            trace.mark('read-carrier');
            nativeCarrier =
                (await page.locator('span[title^="Engine: "]').getAttribute('title'))?.startsWith(
                    'Engine: native running'
                ) === true;
        }
        const trial: AuditionTrial = {
            kind,
            pressFrame,
            scheduled: sentinel,
            positive,
            late,
            actionFrame,
            nativeCarrier,
            advancing: before !== null && after !== null && after > before,
        };
        return trial;
    } catch (error) {
        trace.recordFirst(error);
        throw error;
    } finally {
        trace.mark('pointer-cleanup');
        try {
            await page.mouse.up();
        } finally {
            await press.evaluate((w) => w.cleanup());
            await press.dispose();
        }
    }
}
async function observeTrials(
    page: Page,
    observer: Capture,
    observations: AuditionObservations,
    trace: AuditionTrace
): Promise<void> {
    const playback = page.getByRole('group', { name: 'Playback controls', exact: true });
    const editor = deviceEditor(page, 'Grand Boule');
    const selected = page
        .getByRole('grid', { name: 'Track list', exact: true })
        .locator('[data-track-id][aria-selected="true"]');
    const beat = async () => renderedPlayheadBeat((await page.getByTestId('transport-playhead').textContent()) ?? '');
    for (const kind of ['held', 'release', 'close'] as const) {
        trace.trial(kind);
        trace.mark('stop');
        await playback.getByRole('button', { name: 'Stop', exact: true }).click();
        trace.mark('reset-playhead');
        await until(async () => (await beat()) === 0);
        trace.mark('read-quiet');
        let quiet = await sampleOutput(observer, observations);
        for (let attempt = 0; quiet.rms > 0.0001 && attempt < 10; attempt++) {
            quiet = await sampleOutput(observer, observations);
        }
        const quietLimit = 0.0001;
        trace.mark('check-quiet', { measured: quiet.rms, threshold: quietLimit });
        assert(quiet.rms <= quietLimit, 'output did not settle to measured quiet');
        if (!observations.quiet) {
            observations.quiet = quiet;
        }
        if (kind === 'close') {
            // Previous normal release keeps the panel open.
            trace.mark('recheck-editor');
            await editor.waitFor({ state: 'visible' });
        }
        trace.mark('track-identity');
        assert.equal(await selected.getAttribute('data-track-id'), observations.trackId);
        trace.mark('play');
        await playback.getByRole('button', { name: 'Play', exact: true }).click();
        trace.mark('advance-playhead');
        await until(async () => ((await beat()) ?? -1) > 0.25);
        trace.mark('read-scheduled-a3');
        const sentinel = await sampleOutput(observer, observations);
        const sentinelThreshold = Math.max(0.00001, quiet.rms * 10);
        trace.mark('check-scheduled-a3', { measured: sentinel.sentinel, threshold: sentinelThreshold });
        assert(sentinel.sentinel > sentinelThreshold, 'no positive scheduled A3 sentinel');
        observations.trials.push(await heldTrial(page, observer, observations, kind, sentinel, trace));
        trace.mark('track-identity');
        assert.equal(await selected.getAttribute('data-track-id'), observations.trackId);
    }
    trace.trial(null);
    trace.mark('final-stop');
    await playback.getByRole('button', { name: 'Stop', exact: true }).click();
}

export async function driveDesktopGrandBouleAudition(
    binary: string,
    observations: AuditionObservations
): Promise<void> {
    try {
        assert.equal(audio(['-c', '-t', 'output']), DEVICE);
        observations.output = DEVICE;
        assert(audio(['-a', '-t', 'input']).split('\n').includes(DEVICE));
        assertBlackHoleInput();
        observations.input = DEVICE;
    } catch {
        observations.unavailable = 'exact-blackhole-device-unavailable';
    }
    if (observations.unavailable) {
        return;
    }
    const trace = createAuditionTrace(observations);
    let app: Awaited<ReturnType<typeof launchEditorSession>> | undefined;
    let capture: Awaited<ReturnType<typeof captureBlackHole>> | undefined;
    try {
        app = await launchEditorSession(binary);
        const { page } = app;
        page.setDefaultTimeout(STEP_TIMEOUT_MS);
        await step(
            'ready packaged workspace',
            () =>
                readyWorkspace(
                    page,
                    page.getByRole('complementary', { name: 'Browser panel', exact: true }),
                    page.getByRole('group', { name: 'Playback controls', exact: true })
                ),
            8 * STEP_TIMEOUT_MS
        );
        let allowHiddenDefault: boolean;
        try {
            allowHiddenDefault = blackHoleCaptureAllowsHiddenDefault();
        } catch {
            observations.unavailable = 'exact-blackhole-device-unavailable';
            return;
        }
        try {
            capture = await step(
                'admit BlackHole media capture',
                () => captureBlackHole(page, allowHiddenDefault),
                STEP_TIMEOUT_MS
            );
        } catch (error) {
            observations.unavailable = captureAdmissionFailure(error);
            return;
        }
        const observer = capture;
        assert.equal(await observer.evaluate((c) => c.input), DEVICE);
        observations.quiet = await sampleOutput(observer, observations);
        const card = await step(
            'prepare Grand Boule UI fixture',
            () => fixture(page, observations),
            8 * STEP_TIMEOUT_MS
        );
        await observeTrials(page, observer, observations, trace);
        trace.mark('final-card');
        await card.waitFor({ state: 'visible' });
    } catch (error) {
        trace.recordFirst(error);
        throw error;
    } finally {
        try {
            if (capture) {
                await capture.evaluate((c) => c.close());
                await capture.dispose();
            }
        } finally {
            if (app) {
                await quitEditorSession(app);
                observations.appQuit = true;
            }
        }
    }
}
