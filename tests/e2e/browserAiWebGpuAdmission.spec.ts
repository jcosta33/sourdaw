import { type Locator, type Page, type TestInfo } from '@playwright/test';

import {
    getBrowserAiWebGpuHardwareRequirement,
    probeBrowserWebGpuHardware,
    requireBrowserWebGpuHardware,
} from './browserAiHardware';
import { expect, test } from './e2eTest';
import { choose_view_entry, launch_new_project_via_ui, setupWorkspace } from './e2eUtils';

const CAPABILITY_STORAGE_KEY = 'sourdaw-browser-ai-capability';

type DdspRenderProbe = {
    prepare: () => Promise<{ artifactCount: number; ready: boolean }>;
    renderOffline: () => Promise<{
        admissionWithheld: boolean;
        backend: string;
        finite: boolean;
        peak: number;
        pcmLength: number;
    }>;
};

/**
 * The reasons the product is allowed to give for refusing WebGPU. A refusal
 * naming anything else is an unadmitted verdict, so the report contract below
 * rejects it rather than reading the refusal as merely "unavailable".
 */
const WEB_GPU_UNAVAILABLE_REASONS = [
    'missing-surface',
    'adapter-unavailable',
    'fallback-adapter',
    'device-unavailable',
    'probe-failed',
] as const;

type WebGpuUnavailableReason = (typeof WEB_GPU_UNAVAILABLE_REASONS)[number];

type BrowserAiWebGpuResult = { status: 'supported' } | { reason: WebGpuUnavailableReason; status: 'unavailable' };

type BrowserAiCapabilityReport = {
    capability: 'supported' | 'unsupported-browser';
    crossOriginIsolated: boolean;
    opfsAvailable: boolean;
    webGpu: BrowserAiWebGpuResult;
    workerAvailable: boolean;
};

declare global {
    // oxlint-disable-next-line typescript/consistent-type-definitions -- Window must merge with the DOM global.
    interface Window {
        __SOURDAW_DDSP_RENDER_PROBE__?: DdspRenderProbe;
    }
}

function isWebGpuUnavailableReason(value: unknown): value is WebGpuUnavailableReason {
    return typeof value === 'string' && (WEB_GPU_UNAVAILABLE_REASONS as readonly string[]).includes(value);
}

/**
 * The persisted probe result is a closed discriminated union: admission carries
 * a bare `supported`, and a refusal carries exactly one admitted reason. Both
 * arms are key-exact so a field grown onto either one is caught here instead of
 * passing unobserved through the boundary assertions.
 */
function isWebGpuProbeResult(value: unknown): value is BrowserAiWebGpuResult {
    if (!isRecord(value)) {
        return false;
    }
    if (value.status === 'supported') {
        return Object.keys(value).length === 1;
    }
    return value.status === 'unavailable' && Object.keys(value).length === 2 && isWebGpuUnavailableReason(value.reason);
}

function isBrowserAiCapabilityReport(value: unknown): value is BrowserAiCapabilityReport {
    if (!isRecord(value)) {
        return false;
    }
    return (
        (value.capability === 'supported' || value.capability === 'unsupported-browser') &&
        typeof value.crossOriginIsolated === 'boolean' &&
        typeof value.opfsAvailable === 'boolean' &&
        typeof value.workerAvailable === 'boolean' &&
        isWebGpuProbeResult(value.webGpu)
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function getBrowserAiCapabilityReport(page: Page, testInfo: TestInfo): Promise<BrowserAiCapabilityReport> {
    await expect
        .poll(() => page.evaluate((key) => window.localStorage.getItem(key) !== null, CAPABILITY_STORAGE_KEY))
        .toBe(true);
    const observedReport: unknown = await page.evaluate((key) => {
        const cached = window.localStorage.getItem(key);
        if (cached === null) {
            return null;
        }
        const parsed: unknown = JSON.parse(cached);
        return parsed;
    }, CAPABILITY_STORAGE_KEY);
    await testInfo.attach('browser-ai-capability-report', {
        body: JSON.stringify(observedReport),
        contentType: 'application/json',
    });
    expect(isBrowserAiCapabilityReport(observedReport)).toBe(true);
    if (!isBrowserAiCapabilityReport(observedReport)) {
        throw new Error('Browser AI capability report did not match its public runtime contract');
    }
    return observedReport;
}

async function waitForDdspRenderProbe(page: Page): Promise<void> {
    await expect
        .poll(() =>
            page
                .evaluate(() => typeof window.__SOURDAW_DDSP_RENDER_PROBE__)
                .catch((error: unknown) => {
                    // Vite re-optimizes the probe's worker dependencies on first import and
                    // reloads the page mid-poll; a sentinel keeps polling across the reload.
                    if (error instanceof Error && error.message.includes('Execution context was destroyed')) {
                        return 'reloading';
                    }
                    throw error;
                })
        )
        .toBe('object');
}

async function renderDdspAfterViteWorkerOptimization(
    page: Page
): Promise<Awaited<ReturnType<DdspRenderProbe['renderOffline']>>> {
    try {
        return await page.evaluate(() => window.__SOURDAW_DDSP_RENDER_PROBE__!.renderOffline());
    } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('Execution context was destroyed')) {
            throw error;
        }
        await page.waitForLoadState('load');
        await waitForDdspRenderProbe(page);
        expect(page.url()).toContain('/tests/e2e/ddspRenderProbe.html');
        return page.evaluate(() => window.__SOURDAW_DDSP_RENDER_PROBE__!.renderOffline());
    }
}

async function openBrowserAiPreferences(page: Page): Promise<Locator> {
    await choose_view_entry(page, 'toggle-preferences');
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'AI', exact: true }).click();
    return dialog;
}

async function assertBrowserAiCapabilityBoundary({
    page,
    testInfo,
}: {
    page: Page;
    testInfo: TestInfo;
}): Promise<{ supportsHardwareWebGpu: boolean }> {
    const hardwareProbe = await probeBrowserWebGpuHardware(page);
    const hardwareRequirement = getBrowserAiWebGpuHardwareRequirement(testInfo.project.metadata);
    if (hardwareRequirement === 'required') {
        requireBrowserWebGpuHardware(hardwareProbe);
    }

    const observedReport = await getBrowserAiCapabilityReport(page, testInfo);
    const dialog = await openBrowserAiPreferences(page);
    if (hardwareProbe.status === 'unavailable') {
        // A refusal names why it refused. The report contract has already
        // pinned that reason to the admitted vocabulary and the arm to exactly
        // two keys, so matching the discriminant here neither invents a runner
        // specific reason nor lets an unnamed refusal through.
        expect(observedReport).toEqual(
            expect.objectContaining({
                capability: 'unsupported-browser',
                webGpu: expect.objectContaining({ status: 'unavailable' }),
            })
        );
        await expect(dialog.getByText('Browser AI Unavailable', { exact: true })).toBeVisible();
        await expect(dialog.getByRole('status', { name: 'Browser AI capabilities' })).toHaveCount(0);
        return { supportsHardwareWebGpu: false };
    }

    expect(observedReport).toEqual(
        expect.objectContaining({
            capability: 'supported',
            webGpu: { status: 'supported' },
            crossOriginIsolated: true,
            workerAvailable: true,
            opfsAvailable: true,
        })
    );
    expect(observedReport).not.toHaveProperty('chromeVersion');

    const capabilityStatus = dialog.getByRole('status', { name: 'Browser AI capabilities' });
    await expect(capabilityStatus).toBeVisible();
    const webGpuRow = capabilityStatus.getByText('WebGPU', { exact: true }).locator('..');
    await expect(webGpuRow.getByText('Available', { exact: true })).toBeVisible();
    await expect(capabilityStatus.getByText('Cross-Origin Isolation', { exact: true })).toBeVisible();
    await expect(capabilityStatus.getByText('Web Workers', { exact: true })).toBeVisible();
    await expect(capabilityStatus.getByText('Not Measured', { exact: true })).toBeVisible();
    return { supportsHardwareWebGpu: true };
}

test('proves the live Chromium Browser AI admission boundary without skipping', async ({ page }, testInfo) => {
    // This is the dedicated job's first navigation, so it must cover Vite's cold
    // transform before the launch-screen readiness gate can observe the app.
    test.setTimeout(180_000);
    await setupWorkspace(page);
    await launch_new_project_via_ui(page);

    await assertBrowserAiCapabilityBoundary({ page, testInfo });
});

test('refuses DDSP download and render while checkpoint weights are unlicensed', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    await setupWorkspace(page);
    await launch_new_project_via_ui(page);
    await assertBrowserAiCapabilityBoundary({ page, testInfo });

    let magentaRequests = 0;
    await page.route('https://storage.googleapis.com/**', (route) => {
        magentaRequests += 1;
        return route.abort('blockedbyclient');
    });

    await page.goto('/tests/e2e/ddspRenderProbe.html');
    await waitForDdspRenderProbe(page);

    const prepareError: string | null = await page.evaluate(() =>
        window.__SOURDAW_DDSP_RENDER_PROBE__!.prepare().then(
            () => null,
            (error: unknown) => (error instanceof Error ? error.message : String(error))
        )
    );
    expect(prepareError).toBe('DDSP model artifacts are not admitted in this release');

    const renderError: string | null = await renderDdspAfterViteWorkerOptimization(page).then(
        () => null,
        (error: unknown) => (error instanceof Error ? error.message : String(error))
    );
    expect(renderError ?? '').toContain('DDSP rendering is not release-admitted');

    expect(magentaRequests).toBe(0);
    await testInfo.attach('ddsp-withhold-proof', {
        body: JSON.stringify({ prepareError, renderError, magentaRequests }),
        contentType: 'application/json',
    });
});
