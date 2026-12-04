import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

import { errors, type Locator, type Page } from 'playwright';

import { deviceEditor, devicesNamed } from './desktopEditorFamilyDrive.ts';
import { renderedPlayheadBeat } from './desktopEditorWorkspaceEvidence.ts';
import { launchEditorSession, quitEditorSession, readyWorkspace } from './desktopFermenterDrive.ts';
import {
    CaptureReadError,
    measureEarlyPreview,
    measurePreviewCoverage,
    measureReferencePhase,
    measureSignalWindow,
    type AuditionObservations,
    type AuditionOperationFailure,
    type AuditionTrial,
} from './desktopGrandBouleAuditionEvidence.ts';
import { captureAdmissionFailure, captureGrandBouleBlackHole, captureReadFailure } from './desktopGrandBouleCapture.ts';
import { grandBouleNativeTiming, readGrandBouleNativeTiming } from './desktopGrandBouleNativeTiming.ts';
import { observeGrandBouleReceiverIntegrity } from './desktopGrandBouleReceiverIntegrity.ts';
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
const REFERENCE_FILE = 'grand-boule-reference-a3.wav';

function referenceWave(): Buffer {
    const rate = 44100;
    const frames = rate * 40;
    const dataBytes = frames * 2;
    const wav = Buffer.alloc(44 + dataBytes);
    wav.write('RIFF');
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(rate, 24);
    wav.writeUInt32LE(rate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(dataBytes, 40);
    for (let i = 0; i < frames; i += 1) {
        const edge = Math.min(1, i / 500, (frames - i) / 500);
        wav.writeInt16LE(Math.round(3000 * edge * Math.sin((2 * Math.PI * 220 * i) / rate)), 44 + 2 * i);
    }
    return wav;
}

function identifiedTrack(trackList: Locator, id: string | null | undefined): Locator {
    assert(id && /^[a-zA-Z0-9_-]{1,80}$/u.test(id), 'missing or invalid generated track identity');
    return trackList.locator(`[data-track-id="${id}"]`);
}

async function importReference(page: Page, trackList: Locator, inspector: Locator): Promise<string> {
    const rows = trackList.locator('[data-track-id]');
    const readIds = () => rows.evaluateAll((elements) => elements.map((el) => el.getAttribute('data-track-id')));
    const originalIds = await readIds();
    await page.getByTestId('add-track-button').getByRole('button').click();
    await page.getByTestId('add-track-audio').click();
    await rows.nth(originalIds.length).waitFor({ state: 'attached' });
    const [id, ...additional] = (await readIds()).filter((candidate) => !originalIds.includes(candidate));
    assert(id && additional.length === 0, 'expected one new audio track');
    const track = identifiedTrack(trackList, id);
    await track.click({ position: { x: 8, y: 12 }, button: 'right' });
    const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        page.getByRole('menuitem', { name: /Import Audio/iu }).click(),
    ]);
    await chooser.setFiles({ name: REFERENCE_FILE, mimeType: 'audio/wav', buffer: referenceWave() });
    await track.and(trackList.locator('[aria-selected="true"]')).waitFor({ state: 'visible' });
    await inspector.getByText(/^Clips \(1\)$/u).waitFor();
    await inspector.getByText(/^grand-boule-reference-a3(?:\.wav)?$/u).waitFor();
    return id;
}

async function fixture(page: Page, observations: AuditionObservations): Promise<Locator> {
    const browser = page.getByRole('complementary', { name: 'Browser panel', exact: true });
    const playback = page.getByRole('group', { name: 'Playback controls', exact: true });
    await readyWorkspace(page, browser, playback);
    await browser.getByRole('tab', { name: 'Instruments', exact: true }).click();
    await browser.getByRole('button', { name: /^Grand Boule\b/u }).click();
    const editor = deviceEditor(page, 'Grand Boule');
    await editor.waitFor({ state: 'visible' });
    const trackList = page.getByRole('grid', { name: 'Track list', exact: true });
    const selected = trackList.locator('[data-track-id][aria-selected="true"]');
    observations.trackId = await selected.getAttribute('data-track-id');
    const grandTrack = identifiedTrack(trackList, observations.trackId);
    const inspector = page.getByRole('complementary', { name: 'Inspector panel', exact: true });
    const grandCards = devicesNamed(inspector, 'Grand Boule');
    observations.deviceId = cardDeviceId(await grandCards.getAttribute('data-testid'));
    const card = grandCards.and(page.getByTestId(`device-card-${observations.deviceId}`));
    await editor.getByRole('button', { name: 'Close Grand Boule', exact: true }).press('Enter');
    await editor.waitFor({ state: 'detached' });

    // A long, separate arrangement source keeps the playback witness independent of piano decay.
    observations.referenceTrackId = await importReference(page, trackList, inspector);
    assert.notEqual(observations.referenceTrackId, observations.trackId);
    await grandTrack.click({ position: { x: 8, y: 12 } });
    await grandTrack.and(selected).waitFor({ state: 'visible' });
    await card.getByText('Grand Boule', { exact: true }).click();
    await editor.waitFor({ state: 'visible' });
    await editor.getByRole('button', { name: 'Piano keyboard', exact: true }).click();
    await editor.getByLabel('Grand Boule interactive piano', { exact: true }).waitFor({ state: 'visible' });
    return card;
}

type Capture = Awaited<ReturnType<typeof captureGrandBouleBlackHole>>;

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
    let current: Omit<AuditionOperationFailure, 'error' | 'restartClock'> | null = null;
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
        recordFirst(error: unknown, restartClock?: AuditionOperationFailure['restartClock']): void {
            if (current === null || observations.operationFailure !== null) {
                return;
            }
            const failure: AuditionOperationFailure = { ...current, error: auditionErrorClass(error) };
            if (restartClock !== undefined) {
                failure.restartClock = restartClock;
            }
            observations.operationFailure = failure;
        },
    };
}
type AuditionTrace = ReturnType<typeof createAuditionTrace>;

async function readCaptured<Result>(observations: AuditionObservations, read: () => Promise<Result>): Promise<Result> {
    try {
        return await read();
    } catch (error) {
        const failure = captureReadFailure(error);
        if (!failure) {
            throw error;
        }
        observations.unavailable = failure;
        throw new CaptureReadError(failure);
    }
}

async function sampleOutput(observer: Capture, observations: AuditionObservations) {
    return measureSignalWindow(await readCaptured(observations, () => observer.evaluate((c) => c.sample(0, 32768))));
}

async function anchoredOutput(observer: Capture, observations: AuditionObservations, start: number, count: number) {
    return readCaptured(observations, () =>
        observer.evaluateHandle((c, window) => c.sample(window.start, window.count), { start, count })
    );
}

async function observePianoGesture(piano: Locator, observer: Capture, kind: AuditionTrial['kind']) {
    return piano.evaluateHandle(
        (element, { receiver, kind }) => {
            let pressFrame: number | null = null;
            let pointerId: number | null = null;
            let actionFrame: number | null = null;
            const closeButton = element
                .closest('[data-device-editor]')
                ?.querySelector('button[aria-label="Close Grand Boule"]');
            const down = (event: Event): void => {
                if (
                    event instanceof PointerEvent &&
                    event.isTrusted &&
                    event.isPrimary &&
                    event.button === 0 &&
                    pressFrame === null
                ) {
                    pointerId = event.pointerId;
                    pressFrame = receiver.frame();
                }
            };
            const release = (event: PointerEvent): void => {
                if (event.isTrusted && event.pointerId === pointerId && event.button === 0 && actionFrame === null) {
                    actionFrame = receiver.frame();
                }
            };
            const close = (event: Event): void => {
                if (event.isTrusted && actionFrame === null) {
                    actionFrame = receiver.frame();
                }
            };
            element.addEventListener('pointerdown', down, true);
            if (kind === 'release') {
                window.addEventListener('pointerup', release, true);
            }
            if (kind === 'close') {
                closeButton?.addEventListener('click', close, true);
            }
            return {
                pressFrame: () => pressFrame,
                actionFrame: () => (kind === 'held' ? receiver.frame() : actionFrame),
                cleanup: () => {
                    element.removeEventListener('pointerdown', down, true);
                    window.removeEventListener('pointerup', release, true);
                    closeButton?.removeEventListener('click', close, true);
                },
            };
        },
        { receiver: observer, kind }
    );
}

type GestureWitness = Awaited<ReturnType<typeof observePianoGesture>>;

async function observeTrialWindows(
    page: Page,
    editor: Locator,
    observer: Capture,
    observations: AuditionObservations,
    kind: AuditionTrial['kind'],
    pressFrame: number,
    witness: GestureWitness,
    trace: AuditionTrace
) {
    const positiveStart = pressFrame + 4096;
    const positiveEnd = positiveStart + 32768;
    trace.mark('read-positive');
    // Keep the positive PCM in the renderer until the physical action and late acquisition finish.
    const positiveHandle = await anchoredOutput(observer, observations, positiveStart, 32768);
    try {
        if (kind === 'release') {
            trace.mark('release-preview');
            await page.mouse.up();
        }
        if (kind === 'close') {
            trace.mark('close-editor');
            await page.keyboard.press('Enter');
        }
        trace.mark('read-action-frame');
        const actionFrame = await witness.evaluate((w) => w.actionFrame());
        assert(actionFrame !== null, 'expected trusted audition action');
        trace.mark('read-late');
        const lateHandle = await anchoredOutput(observer, observations, positiveEnd, 98304);
        try {
            if (kind === 'close') {
                trace.mark('close-editor');
                await editor.waitFor({ state: 'detached' });
            }
            trace.mark('read-positive');
            const positive = measureSignalWindow(await positiveHandle.jsonValue());
            trace.mark('read-late');
            const latePcm = await lateHandle.jsonValue();
            const late = measureSignalWindow(latePcm);
            const early = measureEarlyPreview(latePcm, actionFrame);
            const coverage = measurePreviewCoverage(latePcm);
            return { positive, late, early, coverage, latePcm, actionFrame };
        } finally {
            await lateHandle.dispose();
        }
    } finally {
        await positiveHandle.dispose();
    }
}

async function heldTrial(
    page: Page,
    observer: Capture,
    observations: AuditionObservations,
    kind: AuditionTrial['kind'],
    sentinel: AuditionTrial['scheduled'],
    trace: AuditionTrace
) {
    const editor = deviceEditor(page, 'Grand Boule');
    const beat = async () => renderedPlayheadBeat((await page.getByTestId('transport-playhead').textContent()) ?? '');
    const piano = editor.getByLabel('Grand Boule interactive piano', { exact: true });
    trace.mark('piano-hit-target');
    const box = await piano.boundingBox();
    assert(box);
    const p = { x: box.x + box.width * 0.461077, y: box.y + box.height * 0.81472 };
    assert(await piano.evaluate((el, point) => document.elementFromPoint(point.x, point.y) === el, p));
    trace.mark('pointer-down');
    const witness = await observePianoGesture(piano, observer, kind);
    try {
        await page.mouse.move(p.x, p.y);
        await page.mouse.down();
        trace.mark('read-press-frame');
        const pressFrame = await witness.evaluate((w) => w.pressFrame());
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
        if (kind === 'close') {
            trace.mark('focus-close');
            const close = editor.getByRole('button', { name: 'Close Grand Boule', exact: true });
            await close.focus();
            assert(await close.evaluate((element) => document.activeElement === element));
        }
        trace.mark('read-playhead');
        const before = await beat();

        const { positive, late, early, coverage, latePcm, actionFrame } = await observeTrialWindows(
            page,
            editor,
            observer,
            observations,
            kind,
            pressFrame,
            witness,
            trace
        );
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
            early,
            coverage,
            actionFrame,
            nativeCarrier,
            advancing: before !== null && after !== null && after > before,
        };
        return { trial, latePcm };
    } catch (error) {
        trace.recordFirst(error);
        throw error;
    } finally {
        trace.mark('pointer-cleanup');
        try {
            await page.mouse.up();
        } finally {
            try {
                await witness.evaluate((w) => w.cleanup());
            } finally {
                await witness.dispose();
            }
        }
    }
}
async function readRestartClock(page: Page): Promise<AuditionOperationFailure['restartClock']> {
    const read = () =>
        page.evaluate(async () => {
            const bridge: unknown = Reflect.get(window, 'sourdaw');
            if (typeof bridge !== 'object' || bridge === null) {
                return null;
            }
            const invoke: unknown = Reflect.get(bridge, 'invoke');
            if (typeof invoke !== 'function') {
                return null;
            }
            const readPosition = invoke as (command: 'engine_transport_position', args: []) => Promise<unknown>;
            const result = await readPosition('engine_transport_position', []);
            if (typeof result !== 'object' || result === null) {
                return null;
            }
            const { running, playing, playheadFrame } = result as Record<string, unknown>;
            if (
                typeof running !== 'boolean' ||
                typeof playing !== 'boolean' ||
                typeof playheadFrame !== 'number' ||
                !Number.isSafeInteger(playheadFrame) ||
                playheadFrame < 0
            ) {
                return null;
            }
            return { running, playing, playheadFrame };
        });
    try {
        return await step(
            'classify native audition restart',
            async () => {
                let previous = await read();
                for (let attempt = 0; attempt < 4; attempt += 1) {
                    if (!previous) {
                        return 'unavailable';
                    }
                    await new Promise((resolve) => setTimeout(resolve, 50));
                    const next = await read();
                    if (!next) {
                        return 'unavailable';
                    }
                    if (!next.running) {
                        return 'engine-not-rendering';
                    }
                    if (!next.playing) {
                        return 'transport-stopped';
                    }
                    if (previous.running && previous.playing && next.playheadFrame > previous.playheadFrame) {
                        return 'advancing';
                    }
                    previous = next;
                }
                return 'playing-motion-unobserved';
            },
            1000
        );
    } catch {
        return 'unavailable';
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
    const timing: NonNullable<AuditionObservations['nativeTiming']> = [];
    observations.nativeTiming = timing;
    const referenceTrackId = observations.referenceTrackId ?? '';
    const startTiming = grandBouleNativeTiming(page, () =>
        observer.evaluate(readGrandBouleNativeTiming, referenceTrackId)
    );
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
        const stopTiming = startTiming(kind, timing);
        try {
            trace.mark('play');
            await playback.getByRole('button', { name: 'Play', exact: true }).click();
            try {
                trace.mark('acknowledge-play');
                await playback.getByRole('button', { name: 'Pause', exact: true }).waitFor({ state: 'visible' });
                trace.mark('advance-playhead');
                await until(async () => ((await beat()) ?? -1) > 0.25);
            } catch (error) {
                stopTiming();
                trace.recordFirst(error, await readRestartClock(page));
                throw error;
            }
            trace.mark('read-scheduled-a3');
            const sentinel = await sampleOutput(observer, observations);
            const sentinelThreshold = Math.max(0.00001, quiet.rms * 10);
            trace.mark('check-scheduled-a3', { measured: sentinel.sentinel, threshold: sentinelThreshold });
            assert(sentinel.sentinel > sentinelThreshold, 'no positive scheduled A3 sentinel');
            const { trial, latePcm } = await heldTrial(page, observer, observations, kind, sentinel, trace);
            observations.trials.push({ ...trial, referencePhase: measureReferencePhase(latePcm) });
        } finally {
            stopTiming();
        }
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
    let capture: Awaited<ReturnType<typeof captureGrandBouleBlackHole>> | undefined;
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
                () => captureGrandBouleBlackHole(page, allowHiddenDefault),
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
        await observeGrandBouleReceiverIntegrity(
            page,
            () => observeTrials(page, observer, observations, trace),
            (integrity) => {
                observations.receiverIntegrity = integrity;
            }
        );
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
