import { spawn, spawnSync } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type Page } from 'playwright';

import { compareGrandBouleReferencePair, MAX_REFERENCE_CAPTURE_BYTES } from './desktopGrandBouleReferencePair.ts';
import { readStableRegularFile } from './proveDesktopFermenter.ts';

const TOOL_TIMEOUT_MS = 12000;
const STOP_TIMEOUT_MS = 5000;
const INFO = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.sourdaw.nightly-reference-observer</string>
<key>CFBundleName</key><string>Sourdaw Nightly reference observer</string>
<key>NSAudioCaptureUsageDescription</key><string>Measure only the Sourdaw test process's reference playback.</string>
<key>NSMicrophoneUsageDescription</key><string>Measure the BlackHole virtual input in the Sourdaw test.</string>
</dict></plist>`;

export function compileReferenceTap(checkout: string, directory: string): string | null {
    const helper = join(directory, 'sourdaw-reference-tap');
    const info = join(directory, 'Info.plist');
    writeFileSync(info, INFO, { flag: 'wx' });
    const result = spawnSync(
        'xcrun',
        [
            'clang',
            '-O2',
            '-mmacosx-version-min=14.2',
            '-fobjc-arc',
            '-Wall',
            '-Wextra',
            '-Werror',
            '-framework',
            'Foundation',
            '-framework',
            'CoreAudio',
            '-Xlinker',
            '-sectcreate',
            '-Xlinker',
            '__TEXT',
            '-Xlinker',
            '__info_plist',
            '-Xlinker',
            info,
            join(checkout, 'scripts', 'desktopGrandBouleReferenceTap.m'),
            '-o',
            helper,
        ],
        { cwd: checkout, stdio: 'ignore', timeout: TOOL_TIMEOUT_MS }
    );
    return result.status === 0 ? helper : null;
}

async function packagedProcessId(page: Page): Promise<number | null> {
    const browser = page.context().browser();
    const session = await browser?.newBrowserCDPSession();
    if (!session) {
        return null;
    }
    try {
        const { processInfo } = await session.send('SystemInfo.getProcessInfo');
        const owners = processInfo.filter(({ type }) => type === 'browser');
        const pid = owners[0]?.id;
        return owners.length === 1 && typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 ? pid : null;
    } finally {
        await session.detach();
    }
}

async function within<Result>(promise: Promise<Result>, ms: number): Promise<Result | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

type CaptureResult =
    | { state: 'measured'; pair: ReturnType<typeof compareGrandBouleReferencePair> }
    | {
          state: 'unavailable';
          reason: 'process-id' | 'tap-admission' | 'tap-ended-early' | 'tap-exit' | 'capture-files';
      };

export async function captureReferencePair(
    page: Page,
    binary: string,
    helper: string,
    directory: string,
    observe: () => Promise<void>
): Promise<CaptureResult> {
    const pid = await packagedProcessId(page).catch(() => null);
    if (!pid) {
        return { state: 'unavailable', reason: 'process-id' };
    }
    const source = join(directory, 'source.bin');
    const input = join(directory, 'input.bin');
    const child = spawn(helper, [String(pid), realpathSync(binary), source, input], {
        stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exited = Promise.withResolvers<{ ok: boolean }>();
    child.once('error', () => exited.resolve({ ok: false }));
    child.once('close', (status) => exited.resolve({ ok: status === 0 }));
    const ready = Promise.withResolvers<boolean>();
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (part: string) => {
        output = (output + part).slice(0, 16);
        if (output === 'ready\n') {
            ready.resolve(true);
        }
    });
    const started = await within(Promise.race([ready.promise, exited.promise.then(() => false)]), TOOL_TIMEOUT_MS);
    let endedEarly = false;
    let exit: { ok: boolean } | null;
    try {
        if (started) {
            await observe();
            endedEarly = child.exitCode !== null || child.signalCode !== null;
        }
    } finally {
        child.kill('SIGTERM');
        exit = await within(exited.promise, STOP_TIMEOUT_MS);
        if (!exit) {
            child.kill('SIGKILL');
            await within(exited.promise, STOP_TIMEOUT_MS);
        }
    }
    if (!started) {
        return { state: 'unavailable', reason: 'tap-admission' };
    }
    if (endedEarly) {
        return { state: 'unavailable', reason: 'tap-ended-early' };
    }
    if (!exit?.ok) {
        return { state: 'unavailable', reason: 'tap-exit' };
    }
    try {
        const limit = { maxBytes: MAX_REFERENCE_CAPTURE_BYTES };
        return {
            state: 'measured',
            pair: compareGrandBouleReferencePair(
                readStableRegularFile(source, limit),
                readStableRegularFile(input, limit)
            ),
        };
    } catch {
        return { state: 'unavailable', reason: 'capture-files' };
    }
}
