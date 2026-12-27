import { readEngineTitle } from './appStartup';
import { BLACKHOLE_DEVICE } from './audioDevices';
import { HarnessError } from './harnessError';
import { assertOutputIsBlackHole } from './outputGuard';

import type { RoutingCheck, RunRecord } from './runRecord';
import type { Page } from 'playwright';

/**
 * The renderer's default audio output as Chromium lists it. Labels stay empty until the
 * page has media permission, so an empty label is recorded as "not observable".
 */
export async function readAppDefaultOutputLabel(page: Page): Promise<string | null> {
    return page.evaluate(async () => {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const fallback = devices.find((device) => device.kind === 'audiooutput' && device.deviceId === 'default');
        return fallback !== undefined && fallback.label !== '' ? fallback.label : null;
    });
}

/**
 * Run before every Play and every loopback capture: the OS default output must be BlackHole
 * and, where the app reveals it, the app's default output must name BlackHole too. The
 * status bar's engine title does not name a device; it is recorded as evidence only.
 */
export async function verifyRouting(page: Page, record: RunRecord, label: string): Promise<RoutingCheck> {
    const defaultOutput = assertOutputIsBlackHole();
    const engineTitle = await readEngineTitle(page);
    const appDefaultOutputLabel = await readAppDefaultOutputLabel(page).catch(() => null);
    const check: RoutingCheck = {
        label,
        at: new Date().toISOString(),
        defaultOutput,
        engineTitle,
        appDefaultOutputLabel,
    };
    record.routingChecks.push(check);
    if (appDefaultOutputLabel !== null && !appDefaultOutputLabel.includes(BLACKHOLE_DEVICE)) {
        throw new HarnessError(
            `The app lists its default output as "${appDefaultOutputLabel}", not ${BLACKHOLE_DEVICE} (${label}).`
        );
    }
    return check;
}
