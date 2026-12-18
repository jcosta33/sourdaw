import {
    dismissAlphaNotice,
    dismissOnboardingTour,
    waitForWorkspaceOrLaunchScreen,
    waitUntilOverlayGone,
} from '../../desktopLatencyLaunch';

import { HarnessError } from './harnessError';
import { templateDisplayName } from './templates';

import type { Page } from 'playwright';

const LAUNCH_TIMEOUT_MS = 90_000;
const PROJECT_TIMEOUT_MS = 180_000;
const DIALOG_TIMEOUT_MS = 30_000;
const ENGINE_TIMEOUT_MS = 60_000;
const ENGINE_TITLE = 'span[title^="Engine: "]';
const STATUS_BAR = 'footer[aria-label="Application status"]';

/** The status bar's engine indicator title, or null while it is not mounted. */
export async function readEngineTitle(page: Page): Promise<string | null> {
    const indicator = page.locator(`${STATUS_BAR} ${ENGINE_TITLE}`).first();
    if ((await indicator.count()) === 0) {
        return null;
    }
    return indicator.getAttribute('title');
}

async function waitForEngineRunning(page: Page): Promise<string> {
    const deadline = Date.now() + ENGINE_TIMEOUT_MS;
    let last: string | null = null;
    while (Date.now() < deadline) {
        last = await readEngineTitle(page);
        // The native engine becomes the audible carrier only once playback starts, so an idle
        // project reports Web Audio; either way the engine must be running before the run goes on.
        if (last !== null && /^Engine: (native|Web Audio) running/u.test(last)) {
            return last;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new HarnessError(`The engine never reported running; last status bar title: ${String(last)}`);
}

/** Opens a demo project through the launch screen (the normal user route) and returns the engine title. */
export async function openTemplateFixture(page: Page, templateId: string): Promise<string> {
    const name = templateDisplayName(templateId);
    const start = await waitForWorkspaceOrLaunchScreen(page, LAUNCH_TIMEOUT_MS);
    if (start !== 'launch-screen') {
        throw new HarnessError(`Expected the launch screen on a fresh scope, found "${start}".`);
    }
    await page.locator('#launch-demo-project').click({ timeout: DIALOG_TIMEOUT_MS });
    await page.getByRole('button', { name, exact: true }).click({ timeout: DIALOG_TIMEOUT_MS });
    await waitUntilOverlayGone(page, PROJECT_TIMEOUT_MS);
    await dismissAlphaNotice(page, DIALOG_TIMEOUT_MS);
    await dismissOnboardingTour(page, DIALOG_TIMEOUT_MS);
    return waitForEngineRunning(page);
}
