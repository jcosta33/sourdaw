import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { chromium, devices, type Browser, type Locator, type Page, type TestInfo } from '@playwright/test';
import { stringify as superjsonStringify } from 'superjson';

import { buildSineWav } from './audioClipFixture';
import { expect, test as baseTest } from './e2eTest';
import {
    wait_for_launch_first_paint,
    launch_new_project,
    PREFERENCES_STORAGE_KEY,
    setupWorkspace,
    wait_for_workspace_ready,
} from './e2eUtils';
import { attach_first_paint_console, first_paint_boot_progress } from './firstPaintDiagnostics';

import type { FirstPaintBootProgress } from './firstPaintDiagnostics';

const MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';
const OFFLINE_IDLE_WINDOW_MS = 500;
const MAX_SCHEDULED_OSCILLATOR_LEAD_SECONDS = 0.1;
const MANUAL_SAVE_PREFERENCES = superjsonStringify({ autoSave: false });
const CRDT_MODULE_DOCUMENT = '/src/modules/CrdtDocument/models/CrdtRootLineage.ts';
const CRDT_DATABASE_NAME = 'sourdaw-crdt-docs';
// Restated from src: Project/repositories/project/storageSupport.ts (DB_NAME/STORE_NAME),
// Project/models/ProjectData.ts (RECENT_PROJECTS_KEY) and the private binding schema in
// Project/repositories/project/projectDirectoryBinding.ts.
const PROJECT_DATABASE_NAME = 'sourdaw-projects';
const PROJECT_STORE_NAME = 'projects';
const RECENT_PROJECTS_KEY = 'sourdaw-recent-projects';
const DIRECTORY_BINDING_DATABASE_NAME = 'sourdaw-project-directory-bindings';
const DIRECTORY_BINDING_STORE_NAME = 'directories';

const test = baseTest.extend<{ exit: ReturnType<typeof createSmokeExitEvidence> }>({
    exit: async ({}, provide, testInfo) => {
        const evidence = createSmokeExitEvidence();
        await provide(evidence);
        if (testInfo.status !== testInfo.expectedStatus) {
            await evidence.receipt();
        }
    },
});

test.use({ serviceWorkers: 'block' });

function dirtyIndicator(page: Page) {
    return page.getByTitle('Unsaved changes');
}

function trackList(page: Page) {
    return page.getByRole('grid', { name: /Track list/i }).first();
}

function isLoopbackEndpoint(url: URL): boolean {
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1';
}

async function blockExternalRequests(page: Page): Promise<() => Promise<void>> {
    const unexpectedEndpoints = { requests: [] as string[], webSockets: [] as string[] };
    await page.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (isLoopbackEndpoint(url)) {
            await route.continue();
            return;
        }
        unexpectedEndpoints.requests.push(url.toString());
        await route.abort('blockedbyclient');
    });
    await page.routeWebSocket('**/*', async (webSocket) => {
        const url = new URL(webSocket.url());
        if (isLoopbackEndpoint(url)) {
            webSocket.connectToServer();
            return;
        }
        unexpectedEndpoints.webSockets.push(url.toString());
        await webSocket.close({ code: 1008, reason: 'External network blocked' });
    });
    return async () => {
        // oxlint-disable-next-line sourdaw-craft/no-fixed-test-sleep -- Observe the entire offline idle window for stray network activity.
        await page.waitForTimeout(OFFLINE_IDLE_WINDOW_MS);
        expect(unexpectedEndpoints, 'offline smoke blocked external runtime endpoints').toEqual({
            requests: [],
            webSockets: [],
        });
    };
}

type AudioContextTestControl = {
    graphState: () => Promise<string>;
    suspend: () => Promise<string | undefined>;
    count: () => Promise<number>;
    lead: () => Promise<number>;
    reset: () => Promise<void>;
    hasContextMismatch: () => Promise<boolean>;
};

async function observeAudioContext(page: Page): Promise<AudioContextTestControl> {
    await page.addInitScript(() => {
        // Resolved per call, never captured: an init script runs before the
        // parser has produced `<html>`, so `document.documentElement` is still
        // null here and only exists by the time the app builds an audio graph.
        const root = () => document.documentElement;
        const nativeCreateGain = AudioContext.prototype.createGain;
        const nativeResume = AudioContext.prototype.resume;
        const nativeStart = OscillatorNode.prototype.start;
        let graphContext: AudioContext | undefined;

        const reportContextMismatch = () => {
            root().dataset.audioContextMismatch = 'true';
        };
        const captureGraphContext = (context: AudioContext) => {
            if (!graphContext) {
                graphContext = context;
                return;
            }
            if (graphContext !== context) {
                reportContextMismatch();
            }
        };

        AudioContext.prototype.createGain = function (this: AudioContext): GainNode {
            const gain = nativeCreateGain.call(this);
            captureGraphContext(this);
            return gain;
        };
        AudioContext.prototype.resume = async function (this: AudioContext): Promise<void> {
            if (graphContext !== this) {
                reportContextMismatch();
            }
            await nativeResume.call(this);
            root().dataset.audioContextGraphState = graphContext?.state ?? 'missing';
        };
        OscillatorNode.prototype.start = function (
            this: OscillatorNode,
            ...args: Parameters<OscillatorNode['start']>
        ): void {
            nativeStart.apply(this, args);
            if (graphContext !== this.context) {
                reportContextMismatch();
                return;
            }
            const currentTime = this.context.currentTime;
            const scheduledTime = args[0] ?? currentTime;
            const lead = scheduledTime - currentTime;
            const count = Number(root().dataset.scheduledOscillatorCount ?? '0');
            root().dataset.scheduledOscillatorCount = String(count + 1);
            root().dataset.scheduledOscillatorLead = String(lead);
        };
        document.addEventListener('sourdaw-test-reset-scheduled-oscillator-count', () => {
            root().dataset.scheduledOscillatorCount = '0';
            delete root().dataset.scheduledOscillatorLead;
        });
        document.addEventListener('sourdaw-test-read-audio-context-state', () => {
            root().dataset.audioContextGraphState = graphContext?.state ?? 'missing';
            document.dispatchEvent(new Event('sourdaw-test-audio-context-state-read'));
        });
        document.addEventListener('sourdaw-test-suspend-audio-context', () => {
            void (async () => {
                if (!graphContext) {
                    root().dataset.audioContextGraphState = 'missing';
                } else {
                    await graphContext.suspend();
                    root().dataset.audioContextGraphState = graphContext.state;
                }
                document.dispatchEvent(new Event('sourdaw-test-audio-context-suspended'));
            })();
        });
    });
    return {
        graphState: () =>
            page.evaluate(
                () =>
                    new Promise<string>((resolve) => {
                        document.addEventListener(
                            'sourdaw-test-audio-context-state-read',
                            () => resolve(document.documentElement.dataset.audioContextGraphState ?? 'missing'),
                            { once: true }
                        );
                        document.dispatchEvent(new Event('sourdaw-test-read-audio-context-state'));
                    })
            ),
        suspend: () =>
            page.evaluate(
                () =>
                    new Promise<string | undefined>((resolve) => {
                        document.addEventListener(
                            'sourdaw-test-audio-context-suspended',
                            () => resolve(document.documentElement.dataset.audioContextGraphState),
                            { once: true }
                        );
                        document.dispatchEvent(new Event('sourdaw-test-suspend-audio-context'));
                    })
            ),
        count: async () =>
            Number(await page.evaluate(() => document.documentElement.dataset.scheduledOscillatorCount ?? '0')),
        lead: async () =>
            Number(await page.evaluate(() => document.documentElement.dataset.scheduledOscillatorLead ?? 'NaN')),
        reset: () =>
            page.evaluate(() => {
                document.dispatchEvent(new Event('sourdaw-test-reset-scheduled-oscillator-count'));
            }),
        hasContextMismatch: async () =>
            (await page.evaluate(() => document.documentElement.dataset.audioContextMismatch)) === 'true',
    };
}

async function openNewProject(page: Page): Promise<() => Promise<void>> {
    const assertOffline = await blockExternalRequests(page);
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: MANUAL_SAVE_PREFERENCES }],
    });
    await launch_new_project(page);
    return assertOffline;
}

async function addMidiTrack(page: Page): Promise<void> {
    const list = trackList(page);
    const before = await list.getByRole('row').count();
    await page.keyboard.press(`${MODIFIER}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
    await page.getByRole('option', { name: 'Add MIDI Track' }).click();
    await expect.poll(() => list.getByRole('row').count()).toBeGreaterThan(before);
    await list.getByText('MIDI 1', { exact: true }).click({ position: { x: 4, y: 6 } });
}

async function midiLaneY(page: Page): Promise<number> {
    const timeline = page.getByLabel('Timeline editor surface');
    const muteBox = await page.getByRole('button', { name: 'Mute MIDI' }).boundingBox();
    const timelineBox = await timeline.boundingBox();
    if (!muteBox || !timelineBox) {
        throw new Error('Mute MIDI or timeline surface has no bounding box');
    }
    return Math.min(Math.max(muteBox.y - timelineBox.y + muteBox.height / 2, 8), timelineBox.height - 8);
}

async function openBottomTab(page: Page, name: string): Promise<void> {
    const dock = page.getByRole('button', { name: 'Toggle bottom dock' });
    if ((await dock.getAttribute('aria-pressed')) !== 'true') {
        await dock.click();
    }
    const tab = page.getByRole('tablist', { name: 'Bottom dock' }).getByRole('tab', { name, exact: true });
    await expect(tab).toBeVisible();
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
}

async function createPlayableMidiClip(page: Page): Promise<Locator> {
    await addMidiTrack(page);
    const timeline = page.getByLabel('Timeline editor surface');
    await expect(timeline).toBeVisible();
    const y = await midiLaneY(page);
    await timeline.click({ button: 'right', position: { x: 30, y } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await expect(page.getByText(/New midi clip/i).first()).toBeVisible();
    await timeline.dblclick({ position: { x: 30, y } });
    const pianoRoll = page.getByLabel('Piano roll editor');
    await expect(pianoRoll).toBeVisible();
    await openBottomTab(page, 'Editor');

    const paint = page.getByRole('button', { name: 'Toggle paint mode' });
    if ((await paint.getAttribute('aria-pressed')) !== 'true') {
        await paint.click();
    }
    await pianoRoll.click({ position: { x: 40, y: 130 } });
    await expect(page.getByTestId('selected-clip-note-count')).toHaveText('1 note');
    return pianoRoll;
}

async function renameProject(page: Page, name: string, previousName = 'Untitled Project'): Promise<void> {
    await page.getByRole('button', { name: previousName, exact: true }).click();
    const projectNameInput = page.locator('input:focus');
    await projectNameInput.fill(name);
    await projectNameInput.press('Enter');
}

async function startBlankProject(page: Page): Promise<void> {
    await page.getByRole('button', { name: 'Project menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'New Project', exact: true }).click();
    await expect(page.getByTestId('project-name')).toHaveText('Untitled Project');
    await expect(page.getByText('Add your first track')).toBeVisible();
    await expect(page.getByRole('grid', { name: /Track list/i })).toHaveCount(0);
}

function createSmokeExitEvidence() {
    const events: string[] = [];
    let cleanupStarted = false;
    let emitted = false;
    return {
        record(event: string) {
            if (events.length === 64) {
                events.shift();
            }
            events.push(event);
        },
        startCleanup() {
            cleanupStarted = true;
            this.record('fixture-cleanup-start');
        },
        async receipt() {
            if (emitted) {
                return;
            }
            emitted = true;
            const snapshot = { cleanup: cleanupStarted ? 'started' : 'not-started', events: [...events] };
            await Promise.allSettled([
                Promise.resolve().then(() =>
                    process.stderr.write(`SOURDAW_SMOKE_EXIT_EVIDENCE ${JSON.stringify(snapshot)}\n`)
                ),
            ]);
        },
    };
}

async function waitForBrowserDisconnect(browser: Browser): Promise<void> {
    if (!browser.isConnected()) {
        return;
    }
    const timeout = AbortSignal.timeout(250);
    await new Promise<void>((resolve) => {
        const finish = () => {
            browser.off('disconnected', finish);
            timeout.removeEventListener('abort', finish);
            resolve();
        };
        browser.once('disconnected', finish);
        timeout.addEventListener('abort', finish, { once: true });
    });
}

async function withExternalProjectPage(
    testInfo: TestInfo,
    baseURL: string | undefined,
    { exit: evidence, stage }: { exit?: ReturnType<typeof createSmokeExitEvidence>; stage?: (name: string) => void },
    run: (page: Page, folderPath: string, markWarmClose: () => void) => Promise<void>
): Promise<void> {
    if (typeof baseURL !== 'string') {
        throw new TypeError('The offline smoke project has no application origin');
    }
    const folderPath = testInfo.outputPath('external-project-root');
    await mkdir(folderPath, { recursive: true });
    const context = await chromium.launchPersistentContext(testInfo.outputPath('external-browser-profile'), {
        ...devices['Desktop Chrome'],
        baseURL,
        headless: true,
        serviceWorkers: 'block',
        // Grants the dropped external directory in this disposable profile;
        // this does not exercise Chrome's normal folder-permission prompt.
        args: ['--enable-experimental-web-platform-features'],
    });
    if (!evidence) {
        try {
            const page = context.pages()[0] ?? (await context.newPage());
            await run(page, folderPath, () => {});
        } finally {
            stage?.('context-close-start');
            await context.close();
            stage?.('context-close-complete');
        }
        return;
    }

    const record = (event: string) => evidence.record(event);
    const progress = new Set([
        'open-start',
        'open-success',
        'open-error',
        'open-blocked',
        'transaction-start',
        'get-start',
        'get-success',
        'get-error',
        'put-start',
        'put-success',
        'put-error',
        'transaction-complete',
        'transaction-error',
        'transaction-abort',
    ]);
    const watchPage = (page: Page) => {
        page.on('crash', () => record('page-crash'));
        page.on('close', () => record('page-close'));
    };
    for (const page of context.pages()) {
        watchPage(page);
    }
    context.on('page', watchPage);
    context.on('close', () => record('context-close'));
    const browser = context.browser();
    browser?.on('disconnected', () => record('browser-disconnected'));
    const closeContext = async () => {
        evidence.startCleanup();
        await context.close();
    };
    try {
        const page = context.pages()[0] ?? (await context.newPage());
        try {
            await page.exposeBinding('__sourdawSmokeExitProgress', (source, token: unknown) => {
                if (
                    source.page === page &&
                    source.frame === page.mainFrame() &&
                    typeof token === 'string' &&
                    progress.has(token)
                ) {
                    record(token);
                }
            });
        } catch {
            record('idb-bridge-unavailable');
        }
        await run(page, folderPath, () => record('warm-page-close-start'));
    } catch (error) {
        if (error instanceof Error && error.message.includes('Target page, context or browser has been closed')) {
            try {
                if (browser) {
                    await waitForBrowserDisconnect(browser);
                }
            } catch {
                record('disconnect-observer-failed');
            }
        }
        await evidence.receipt();
        await Promise.allSettled([closeContext()]);
        throw error;
    }
    try {
        await closeContext();
    } catch (error) {
        await evidence.receipt();
        throw error;
    }
}

async function useExternalProjectFolder(page: Page, folderPath: string): Promise<void> {
    await page.evaluate(() => {
        const target = document.createElement('div');
        target.id = 'external-project-folder-drop';
        target.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:white';
        target.dataset.status = 'waiting';
        let selectedHandle: FileSystemHandle | null = null;
        Object.defineProperty(window, 'showDirectoryPicker', {
            configurable: true,
            value: () => {
                if (!selectedHandle || selectedHandle.kind !== 'directory') {
                    throw new Error('No external project folder was selected');
                }
                return Promise.resolve(selectedHandle);
            },
        });
        target.addEventListener('dragover', (event) => event.preventDefault());
        target.addEventListener('drop', (event) => {
            event.preventDefault();
            const canGetFileSystemHandle = (
                candidate: DataTransferItem
            ): candidate is DataTransferItem & { getAsFileSystemHandle(): Promise<FileSystemHandle | null> } =>
                'getAsFileSystemHandle' in candidate && typeof candidate.getAsFileSystemHandle === 'function';
            const item = Array.from(event.dataTransfer?.items ?? []).find((candidate) => candidate.kind === 'file');
            if (!item || !canGetFileSystemHandle(item)) {
                target.dataset.status = 'missing-dropped-directory';
                return;
            }
            void (async () => {
                try {
                    const handle = await item.getAsFileSystemHandle();
                    if (!handle || handle.kind !== 'directory') {
                        target.dataset.status = 'not-a-directory';
                        return;
                    }
                    target.dataset.readPermission = await handle.queryPermission({ mode: 'read' });
                    target.dataset.writePermission = await handle.queryPermission({ mode: 'readwrite' });
                    selectedHandle = handle;
                    target.dataset.status = 'captured';
                } catch {
                    target.dataset.status = 'directory-handle-rejected';
                }
            })();
        });
        document.body.append(target);
    });
    const cdp = await page.context().newCDPSession(page);
    const data = { items: [], files: [folderPath], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
        await cdp.send('Input.dispatchDragEvent', { type, x: 80, y: 80, data });
    }
    await page.waitForFunction(() => {
        const status = document.getElementById('external-project-folder-drop')?.dataset.status;
        return status !== undefined && status !== 'waiting';
    });
    const status = await page.locator('#external-project-folder-drop').getAttribute('data-status');
    expect(status).toBe('captured');
    expect(await page.locator('#external-project-folder-drop').getAttribute('data-read-permission')).toBe('granted');
    const permission = await page.evaluate(async () => {
        const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
        const read = await handle.queryPermission({ mode: 'read' });
        const beforeWrite = await handle.queryPermission({ mode: 'readwrite' });
        const requestedWrite =
            beforeWrite === 'granted' ? beforeWrite : await handle.requestPermission({ mode: 'readwrite' });
        const afterWrite = await handle.queryPermission({ mode: 'readwrite' });
        return { read, requestedWrite, afterWrite };
    });
    expect(permission).toEqual({ read: 'granted', requestedWrite: 'granted', afterWrite: 'granted' });
    await page.locator('#external-project-folder-drop').evaluate((target) => target.remove());
}

async function expectCommittedProjectFolder(page: Page, folderPath: string): Promise<string> {
    const committed = await page.evaluate(async () => {
        const root = await window.showDirectoryPicker({ mode: 'readwrite' });
        const projects = await root.getDirectoryHandle('projects');
        const folders: FileSystemDirectoryHandle[] = [];
        for await (const handle of projects.values()) {
            if (handle.kind === 'directory') {
                folders.push(handle);
            }
        }
        if (folders.length !== 1) {
            throw new Error('Expected one saved project folder');
        }
        const folder = folders.at(0);
        if (!folder) {
            throw new Error('The saved project folder is unavailable');
        }
        const manifestFile = await (await folder.getFileHandle('manifest.json')).getFile();
        const manifestText = await manifestFile.text();
        const manifest: unknown = JSON.parse(manifestText);
        if (
            typeof manifest !== 'object' ||
            manifest === null ||
            !('document' in manifest) ||
            typeof manifest.document !== 'object' ||
            manifest.document === null ||
            !('path' in manifest.document) ||
            typeof manifest.document.path !== 'string' ||
            !('sha256' in manifest.document) ||
            typeof manifest.document.sha256 !== 'string' ||
            !('format' in manifest)
        ) {
            throw new Error('The project folder has no document manifest entry');
        }
        const document = await (await folder.getFileHandle(manifest.document.path)).getFile();
        return {
            projectId: folder.name,
            format: manifest.format,
            documentBytes: document.size,
            documentPath: manifest.document.path,
            documentHash: manifest.document.sha256,
            manifestText,
        };
    });
    expect(committed.format).toBe('sourdaw-project-directory-v1');
    expect(committed.projectId).toMatch(/^[a-f0-9-]{36}$/);
    expect(committed.documentBytes).toBeGreaterThan(0);
    expect(committed.documentPath).toMatch(/^document\.[a-f0-9]{64}\.sdaw$/);
    const hostFolder = join(folderPath, 'projects', committed.projectId);
    expect(await readFile(join(hostFolder, 'manifest.json'), 'utf8')).toBe(committed.manifestText);
    const hostDocument = await readFile(join(hostFolder, committed.documentPath));
    expect(hostDocument.byteLength).toBe(committed.documentBytes);
    expect(`sha256:${createHash('sha256').update(hostDocument).digest('hex')}`).toBe(committed.documentHash);
    return hostFolder;
}

async function expectDurableOriginal(
    page: Page,
    originalHash: string,
    expected: Buffer,
    windowBytes: number
): Promise<void> {
    const stored = await page.evaluate(
        async ({ hash, encoded, windowBytes }) => {
            const expectedBytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
            const blob = await new Promise<Blob>((resolve, reject) => {
                const request = indexedDB.open('sourdaw-collaboration-original-assets');
                request.onerror = () => reject(request.error ?? new Error('Could not open durable asset database'));
                request.onsuccess = () => {
                    const database = request.result;
                    const transaction = database.transaction('assets', 'readonly');
                    const read = transaction.objectStore('assets').get(`sha256:${hash}`);
                    read.onsuccess = () => resolve(read.result.blob);
                    read.onerror = () => reject(read.error ?? new Error('Could not read durable asset'));
                    transaction.oncomplete = () => database.close();
                };
            });
            if (blob.size !== expectedBytes.length) {
                return { size: blob.size, mismatchOffset: null };
            }
            for (let start = 0; start < blob.size; start += windowBytes) {
                const end = Math.min(start + windowBytes, blob.size);
                const actual = new Uint8Array(await blob.slice(start, end).arrayBuffer());
                if (actual.length !== end - start) {
                    return { size: blob.size, mismatchOffset: start };
                }
                const mismatchIndex = actual.findIndex((byte, index) => byte !== expectedBytes[start + index]);
                if (mismatchIndex !== -1) {
                    return { size: blob.size, mismatchOffset: start + mismatchIndex };
                }
            }
            return { size: blob.size, mismatchOffset: null };
        },
        { hash: originalHash, encoded: expected.toString('base64'), windowBytes }
    );
    expect(stored, 'durable original matches the expected WAV bytes').toEqual({
        size: expected.byteLength,
        mismatchOffset: null,
    });
}

async function clearCrdtDatabase(page: Page): Promise<void> {
    await page.evaluate(async (databaseName) => {
        await new Promise<void>((resolve, reject) => {
            const request = indexedDB.deleteDatabase(databaseName);
            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error ?? new Error('IndexedDB delete failed'));
            request.onblocked = () => reject(new Error('IndexedDB delete was blocked'));
        });
    }, CRDT_DATABASE_NAME);
}

async function recentProjectKey(page: Page, name: string): Promise<string> {
    return page.evaluate(
        ({ name, recentProjectsKey }) => {
            // The project adapter stores the list through superjson, so the entry array is
            // `{ json: [...] }`; a raw array stays readable for completeness.
            const raw = localStorage.getItem(recentProjectsKey);
            const stored: unknown = raw === null ? null : JSON.parse(raw);
            const entries: unknown =
                typeof stored === 'object' && stored !== null && 'json' in stored ? stored.json : stored;
            if (!Array.isArray(entries)) {
                throw new TypeError('The recent-projects index is unreadable');
            }
            for (const entry of entries) {
                if (
                    typeof entry === 'object' &&
                    entry !== null &&
                    'name' in entry &&
                    'key' in entry &&
                    entry.name === name &&
                    typeof entry.key === 'string'
                ) {
                    return entry.key;
                }
            }
            throw new Error(`No recent project entry is named ${name}`);
        },
        { name, recentProjectsKey: RECENT_PROJECTS_KEY }
    );
}

async function deleteProjectRecord(page: Page, databaseName: string, storeName: string, key: string): Promise<void> {
    await page.evaluate(
        async ({ databaseName, storeName, key }) => {
            await new Promise<void>((resolve, reject) => {
                const request = indexedDB.open(databaseName);
                request.onerror = () => reject(request.error ?? new Error(`${databaseName} could not be opened`));
                request.onsuccess = () => {
                    const database = request.result;
                    if (!database.objectStoreNames.contains(storeName)) {
                        database.close();
                        resolve();
                        return;
                    }
                    const transaction = database.transaction(storeName, 'readwrite');
                    transaction.objectStore(storeName).delete(key);
                    transaction.oncomplete = () => {
                        database.close();
                        resolve();
                    };
                    transaction.onerror = () => reject(transaction.error ?? new Error(`Could not delete ${key}`));
                    transaction.onabort = () => reject(transaction.error ?? new Error(`Could not delete ${key}`));
                };
            });
        },
        { databaseName, storeName, key }
    );
}

/**
 * The fresh realm must reopen the project from its folder, never from the
 * named snapshot `loadRecentProject` falls back to when the handle is gone.
 * Drop both the live CRDT copy and the saved snapshot, force a normal
 * launch-screen boot (no `last` bookmark), and prove the folder's manifest and
 * document are readable before the click.
 */
async function prepareFreshRealmForFolderReopen(page: Page, appRootUrl: string, name: string): Promise<string> {
    await page.goto(new URL(CRDT_MODULE_DOCUMENT, appRootUrl).toString());
    const key = await recentProjectKey(page, name);
    await clearCrdtDatabase(page);
    await deleteProjectRecord(page, PROJECT_DATABASE_NAME, PROJECT_STORE_NAME, key);
    await deleteProjectRecord(page, DIRECTORY_BINDING_DATABASE_NAME, DIRECTORY_BINDING_STORE_NAME, 'last');
    const source = await page.evaluate(
        async ({ key }) => {
            const bindingModule = await import('/src/modules/Project/repositories/project/projectDirectoryBinding.ts');
            const binding = await bindingModule.projectDirectoryBinding.loadProjectDirectoryBinding(`recent:${key}`);
            if (!binding) {
                throw new Error('The fresh realm lost the project folder binding');
            }
            const directory = await bindingModule.projectDirectoryBinding.openProjectDirectory(
                binding.root,
                binding.projectId,
                false
            );
            const { projectDirectory } = await import('/src/modules/Project/repositories/project/projectDirectory.ts');
            const content = await projectDirectory.read(directory, binding.projectId);
            if (content.document.byteLength === 0) {
                throw new Error('The project folder holds no document');
            }
            return { projectId: binding.projectId, documentBytes: content.document.byteLength };
        },
        { key }
    );
    expect(source.documentBytes).toBeGreaterThan(0);
    return key;
}

const FOLDER_PERMISSION_MESSAGE = 'SOURDAW_FOLDER_PERMISSION_REQUEST';

/**
 * A handle restored from a previous session loses its permission grant; the
 * browser re-asks during the user's gesture. The persistent profile keeps the
 * grant, so downgrade the reported state to force the re-request path.
 */
async function installLostFolderGrant(page: Page, permissionMessage: string | null = null): Promise<void> {
    await page.addInitScript((permissionMessage) => {
        const prototype = FileSystemDirectoryHandle.prototype;
        const queryPermission = prototype.queryPermission;
        prototype.queryPermission = async function (options?: FileSystemHandlePermissionDescriptor) {
            const state = await queryPermission.call(this, options);
            return state === 'granted' ? 'prompt' : state;
        };
        prototype.requestPermission = async function () {
            if (permissionMessage) {
                console.log(permissionMessage);
            }
            const key = '__sourdawFolderGrantRequests';
            Reflect.set(window, key, Number(Reflect.get(window, key) ?? 0) + 1);
            return 'granted';
        };
    }, permissionMessage);
}

async function folderGrantRequestCount(page: Page): Promise<number> {
    return page.evaluate(() => Number(Reflect.get(window, '__sourdawFolderGrantRequests') ?? 0));
}

async function openSavedProjectInFreshPage(
    page: Page,
    name: string,
    {
        loseGrant = false,
        observe,
        stage,
    }: {
        loseGrant?: boolean;
        observe?: (page: Page) => Promise<void>;
        stage?: (name: string, bootProgress?: FirstPaintBootProgress) => void;
    } = {}
) {
    const browserContext = page.context();
    const appRootUrl = new URL('/', page.url()).toString();
    stage?.('old-page-close-start');
    await page.close();
    stage?.('old-page-close-complete');

    const realm = await browserContext.newPage();
    const assertRealmOffline = await blockExternalRequests(realm);
    try {
        stage?.('realm-prepare-start');
        await prepareFreshRealmForFolderReopen(realm, appRootUrl, name);
        stage?.('realm-prepare-complete');
        await assertRealmOffline();
    } finally {
        stage?.('realm-close-start');
        await realm.close();
        stage?.('realm-close-complete');
    }

    const reopenedPage = await browserContext.newPage();
    await observe?.(reopenedPage);
    if (loseGrant) {
        if (stage) {
            reopenedPage.on('console', (message) => {
                if (message.text() === FOLDER_PERMISSION_MESSAGE) {
                    stage('permission-request');
                }
            });
        }
        await installLostFolderGrant(reopenedPage, stage ? FOLDER_PERMISSION_MESSAGE : null);
    }
    const assertOffline = await blockExternalRequests(reopenedPage);
    // Attached before the navigation so a first-paint timeout here — the wait
    // that red in #4781's second case — diagnoses itself from the console.
    const bootTimeline = attach_first_paint_console(reopenedPage);
    stage?.('navigation-start');
    await reopenedPage.goto(appRootUrl);
    stage?.('navigation-complete');
    stage?.('first-paint-start');
    try {
        await wait_for_launch_first_paint(reopenedPage);
    } finally {
        stage?.('first-paint-boot-progress', first_paint_boot_progress(bootTimeline));
    }
    stage?.('first-paint-complete');
    const recentProject = reopenedPage.getByRole('button', { name: `Open recent project ${name}` });
    stage?.('recent-visible-start');
    await expect(recentProject).toBeVisible();
    stage?.('recent-visible-complete');
    stage?.('recent-click-start');
    await recentProject.click();
    stage?.('recent-click-complete');
    stage?.('workspace-ready-start');
    await wait_for_workspace_ready(reopenedPage);
    stage?.('workspace-ready-complete');
    const projectName = reopenedPage.getByTestId('project-name');
    await expect(projectName).toHaveText(name, { timeout: 30_000 });
    if (loseGrant) {
        expect(await folderGrantRequestCount(reopenedPage)).toBeGreaterThan(0);
    }
    return { assertOffline, page: reopenedPage };
}

type FolderPcmEvidence = {
    ranges: [number, number][];
    played: { length: number; frame: number; sampleRate: number; samples: number[] } | null;
};

async function observeFolderPcm(page: Page, maxReadBytes: number): Promise<void> {
    await page.addInitScript((maxBytes) => {
        const evidence: FolderPcmEvidence = { ranges: [], played: null };
        Reflect.set(window, '__folderPcmEvidence', evidence);
        let activeReads = 0;

        const observeRange = (blob: Blob, start: number, end: number): void => {
            const read = blob.arrayBuffer.bind(blob);
            Object.defineProperty(blob, 'arrayBuffer', {
                value: async () => {
                    evidence.ranges.push([start, end]);
                    activeReads++;
                    try {
                        if (activeReads !== 1 || end - start > maxBytes) {
                            throw new Error('Folder PCM read exceeded its size or concurrency limit');
                        }
                        return await read();
                    } finally {
                        activeReads--;
                    }
                },
            });
        };
        const getFile = FileSystemFileHandle.prototype.getFile;
        FileSystemFileHandle.prototype.getFile = async function () {
            const file = await getFile.call(this);
            if (!/^channel\.[a-f0-9]{64}\.f32le$/.test(file.name)) {
                return file;
            }
            observeRange(file, 0, file.size);
            const slice = file.slice.bind(file);
            Object.defineProperty(file, 'slice', {
                value: (start: number, end: number) => {
                    const blob = slice(start, end);
                    observeRange(blob, start, end);
                    return blob;
                },
            });
            return file;
        };

        const start = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...args): void {
            start.apply(this, args);
            if (
                Reflect.get(window, '__folderPcmPlaybackArmed') !== true ||
                !this.buffer ||
                this.buffer.length * Float32Array.BYTES_PER_ELEMENT <= maxBytes
            ) {
                return;
            }
            const frame = Math.round((args[1] ?? 0) * this.buffer.sampleRate);
            evidence.played ??= {
                length: this.buffer.length,
                frame,
                sampleRate: this.buffer.sampleRate,
                samples: Array.from(this.buffer.getChannelData(0).subarray(frame, frame + 8)),
            };
        };
    }, maxReadBytes);
}

test.describe('Offline project smoke', () => {
    test('launches a new project into the workspace', async ({ page }) => {
        // This first offline leg pays the cold first-run application transform.
        test.setTimeout(150_000);
        const assertOffline = await openNewProject(page);

        await expect(page.getByRole('group', { name: 'Playback controls' })).toBeVisible();
        await expect(page.getByText('Add your first track')).toBeVisible();
        await assertOffline();
    });

    test('saves and reopens an edited project', async ({ baseURL }, testInfo) => {
        const started = performance.now();
        const stage = (name: string, bootProgress?: FirstPaintBootProgress) => {
            const receipt = `SOURDAW_REOPEN_STAGE ${JSON.stringify({ stage: name, elapsedMs: Math.round(performance.now() - started), bootProgress })}\n`;
            try {
                process.stderr.write(receipt);
            } catch {
                void Promise.allSettled([Promise.resolve().then(() => process.stdout.write(receipt))]);
            }
        };
        await withExternalProjectPage(testInfo, baseURL, { stage }, async (page, folderPath) => {
            const assertOffline = await openNewProject(page);
            await useExternalProjectFolder(page, folderPath);
            await expect(dirtyIndicator(page)).toHaveCount(0);

            await renameProject(page, 'Smoke Persistence');

            await addMidiTrack(page);
            await expect(dirtyIndicator(page)).toBeVisible();

            await page.keyboard.press(`${MODIFIER}+s`);
            await expect(dirtyIndicator(page)).toHaveCount(0);
            await expectCommittedProjectFolder(page, folderPath);
            await startBlankProject(page);
            await assertOffline();

            let reopened = await openSavedProjectInFreshPage(page, 'Smoke Persistence');
            let secondPageOpened = false;
            try {
                await expect(reopened.page.getByTestId('project-name')).toHaveText('Smoke Persistence');
                await expect(trackList(reopened.page).getByText('MIDI 1', { exact: true })).toBeVisible();
                await reopened.assertOffline();

                // A restored handle lapses its grant between sessions; the user's click must be
                // able to re-ask for it and still reopen the folder bytes.
                reopened = await openSavedProjectInFreshPage(reopened.page, 'Smoke Persistence', {
                    loseGrant: true,
                    stage,
                });
                secondPageOpened = true;
                await expect(reopened.page.getByTestId('project-name')).toHaveText('Smoke Persistence');
                stage('resolved-project-verified');
                await reopened.assertOffline();
                stage('second-page-offline-verified');
            } finally {
                if (secondPageOpened) {
                    stage('reopened-page-close-start');
                }
                await reopened.page.close();
                if (secondPageOpened) {
                    stage('reopened-page-close-complete');
                }
            }
        });
    });

    test('reopens bounded PCM from an external project folder and plays the located region', async ({
        baseURL,
        exit,
    }, testInfo) => {
        const windowBytes = 256 * 1024;
        await withExternalProjectPage(testInfo, baseURL, { exit }, async (page, folderPath, markWarmClose) => {
            const assertOffline = await openNewProject(page);
            await useExternalProjectFolder(page, folderPath);
            const name = 'Smoke saved PCM';
            await renameProject(page, name);
            await page.keyboard.press(`${MODIFIER}+s`);
            await expect(dirtyIndicator(page)).toHaveCount(0);
            const existingFolder = await expectCommittedProjectFolder(page, folderPath);
            await page.keyboard.press(`${MODIFIER}+k`);
            await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add Audio Track');
            await page.getByRole('option', { name: 'Add Audio Track' }).click();
            await trackList(page)
                .locator('[role="row"][data-track-id]')
                .filter({ hasText: 'Audio 1' })
                .click({ button: 'right', position: { x: 8, y: 8 } });
            const chooser = page.waitForEvent('filechooser');
            await page.getByRole('menuitem', { name: /Import Audio/i }).click();
            const original = buildSineWav(7);
            await (await chooser).setFiles({ name: 'saved-take.wav', mimeType: 'audio/wav', buffer: original });
            const timeline = page.getByLabel('Timeline editor surface');
            const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
            await expect(async () => {
                await timeline.click({ position: { x: 30, y: 20 } });
                await expect(inspector.getByText('Clip Gain').first()).toBeVisible({ timeout: 1000 });
            }).toPass({ timeout: 15_000 });

            await page.keyboard.press(`${MODIFIER}+s`);
            await expect(dirtyIndicator(page)).toHaveCount(0);
            const savedFolder = await expectCommittedProjectFolder(page, folderPath);
            expect(savedFolder).toBe(existingFolder);
            const originalHash = createHash('sha256').update(original).digest('hex');
            expect(await readFile(join(savedFolder, 'media', `asset.${originalHash}.bin`))).toEqual(original);
            await page.evaluate((hash) => {
                const evidence = { lookups: 0, reads: [] as number[][], active: 0, peak: 0 };
                Reflect.set(window, '__durableOriginalEvidence', evidence);
                const get = IDBObjectStore.prototype.get;
                IDBObjectStore.prototype.get = function (key) {
                    const request = get.call(this, key);
                    if (
                        this.transaction.db.name === 'sourdaw-collaboration-original-assets' &&
                        this.name === 'assets' &&
                        key === `sha256:${hash}`
                    ) {
                        request.addEventListener('success', () => {
                            const blob: Blob = request.result.blob;
                            evidence.lookups += 1;
                            const readBlob = blob.arrayBuffer.bind(blob);
                            blob.arrayBuffer = async () => {
                                evidence.reads.push([0, blob.size]);
                                evidence.active += 1;
                                evidence.peak = Math.max(evidence.peak, evidence.active);
                                try {
                                    return await readBlob();
                                } finally {
                                    evidence.active -= 1;
                                }
                            };
                            const slice = blob.slice.bind(blob);
                            blob.slice = (start = 0, end = blob.size, type) => {
                                const part = slice(start, end, type);
                                const read = part.arrayBuffer.bind(part);
                                part.arrayBuffer = async () => {
                                    evidence.reads.push([start, end]);
                                    evidence.active += 1;
                                    evidence.peak = Math.max(evidence.peak, evidence.active);
                                    try {
                                        return await read();
                                    } finally {
                                        evidence.active -= 1;
                                    }
                                };
                                return part;
                            };
                        });
                    }
                    return request;
                };
            }, originalHash);
            const resavedName = 'Smoke saved PCM verified';
            await renameProject(page, resavedName, name);
            await page.keyboard.press(`${MODIFIER}+s`);
            await expect(dirtyIndicator(page)).toHaveCount(0);
            const durableEvidence = await page.evaluate(
                () =>
                    Reflect.get(window, '__durableOriginalEvidence') as {
                        lookups: number;
                        reads: number[][];
                        peak: number;
                    }
            );
            expect(durableEvidence.lookups).toBeGreaterThan(0);
            const expectedOriginalRanges = Array.from(
                { length: Math.ceil(original.length / windowBytes) },
                (_, index) => [index * windowBytes, Math.min((index + 1) * windowBytes, original.length)]
            );
            expect(durableEvidence.reads.length).toBeGreaterThan(0);
            expect(durableEvidence.reads.length % expectedOriginalRanges.length).toBe(0);
            for (let index = 0; index < durableEvidence.reads.length; index += expectedOriginalRanges.length) {
                expect(durableEvidence.reads.slice(index, index + expectedOriginalRanges.length)).toEqual(
                    expectedOriginalRanges
                );
            }
            expect(durableEvidence.peak).toBe(1);
            expect(await readFile(join(savedFolder, 'media', `asset.${originalHash}.bin`))).toEqual(original);
            await testInfo.attach('durable-original-save', {
                contentType: 'application/json',
                body: JSON.stringify(durableEvidence),
            });
            const pcmFolder = join(savedFolder, 'pcm');
            const channels = await readdir(pcmFolder);
            expect(channels).toHaveLength(1);
            const pcm = await readFile(join(pcmFolder, channels[0]));
            expect(pcm.byteLength).toBeGreaterThan(windowBytes * 3);
            expect(pcm.byteLength % windowBytes).toBeGreaterThan(0);
            const manifestBefore = await readFile(join(savedFolder, 'manifest.json'));
            const previousBefore = await readFile(join(savedFolder, 'manifest.previous.json'));
            const corruptedOriginal = Buffer.from(original);
            const lastByte = corruptedOriginal.length - 1;
            corruptedOriginal[lastByte] ^= 1;
            expect(corruptedOriginal[lastByte]).not.toBe(original[lastByte]);
            const replacedBlobAccess = await page.evaluate(
                async ({ hash, encoded }) => {
                    const replacementBytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
                    const replacementBlob = new Blob([replacementBytes], { type: 'audio/wav' });
                    const access = { reads: 0, slices: 0 };
                    const deliver = async (token: string) => {
                        const binding = Reflect.get(window, '__sourdawSmokeExitProgress');
                        if (typeof binding === 'function') {
                            await binding(token);
                        }
                    };
                    const report = (token: string) => {
                        void Promise.allSettled([deliver(token)]);
                    };
                    await new Promise<void>((resolve, reject) => {
                        report('open-start');
                        const open = indexedDB.open('sourdaw-collaboration-original-assets');
                        open.addEventListener('blocked', () => report('open-blocked'));
                        open.onerror = () => {
                            report('open-error');
                            reject(open.error ?? new Error('Could not open durable asset database'));
                        };
                        open.onsuccess = () => {
                            report('open-success');
                            const database = open.result;
                            const transaction = database.transaction('assets', 'readwrite');
                            report('transaction-start');
                            const store = transaction.objectStore('assets');
                            report('get-start');
                            const request = store.get(`sha256:${hash}`);
                            request.addEventListener('error', () => report('get-error'));
                            request.onsuccess = () => {
                                report('get-success');
                                const asset = request.result;
                                const replacedBlob: Blob = asset.blob;
                                const read = replacedBlob.arrayBuffer.bind(replacedBlob);
                                replacedBlob.arrayBuffer = () => {
                                    access.reads += 1;
                                    return read();
                                };
                                const slice = replacedBlob.slice.bind(replacedBlob);
                                replacedBlob.slice = (start, end, type) => {
                                    access.slices += 1;
                                    return slice(start, end, type);
                                };
                                report('put-start');
                                const put = store.put({
                                    ...asset,
                                    blob: replacementBlob,
                                });
                                put.addEventListener('success', () => report('put-success'));
                                put.addEventListener('error', () => report('put-error'));
                            };
                            transaction.oncomplete = () => {
                                report('transaction-complete');
                                database.close();
                                resolve();
                            };
                            transaction.onerror = () => {
                                report('transaction-error');
                                reject(transaction.error ?? new Error('Durable asset transaction failed'));
                            };
                            transaction.onabort = () => {
                                report('transaction-abort');
                                reject(transaction.error ?? new Error('Durable asset transaction failed'));
                            };
                        };
                    });
                    return access;
                },
                { hash: originalHash, encoded: corruptedOriginal.toString('base64') }
            );
            expect(replacedBlobAccess, 'mismatch fixture leaves the replaced Blob unread').toEqual({
                reads: 0,
                slices: 0,
            });
            await expectDurableOriginal(page, originalHash, corruptedOriginal, windowBytes);
            await renameProject(page, 'Corrupted original must not save', resavedName);
            await page.keyboard.press(`${MODIFIER}+s`);
            await expect(
                page
                    .getByTestId('notification-toast')
                    .getByText('Save failed — your latest changes could not be persisted.')
            ).toBeVisible();
            expect(await readFile(join(savedFolder, 'manifest.json'))).toEqual(manifestBefore);
            expect(await readFile(join(savedFolder, 'manifest.previous.json'))).toEqual(previousBefore);
            expect(await readFile(join(savedFolder, 'media', `asset.${originalHash}.bin`))).toEqual(original);
            await assertOffline();

            markWarmClose();
            const reopened = await openSavedProjectInFreshPage(page, resavedName, {
                observe: async (nextPage) => {
                    await observeFolderPcm(nextPage, windowBytes);
                    await nextPage.addInitScript((hash) => {
                        const evidence = { gets: 0, reads: 0, taskTurns: 0, puts: 0, completed: 0 };
                        Reflect.set(window, '__folderRepairTransaction', evidence);
                        const transactions = new WeakSet<IDBTransaction>();
                        const get = IDBObjectStore.prototype.get;
                        const put = IDBObjectStore.prototype.put;
                        IDBObjectStore.prototype.get = function (key) {
                            const request = get.call(this, key);
                            if (
                                this.transaction.mode === 'readwrite' &&
                                this.transaction.db.name === 'sourdaw-collaboration-original-assets' &&
                                this.name === 'assets' &&
                                this.transaction.objectStoreNames.contains('ownerAuthorities') &&
                                key === `sha256:${hash}`
                            ) {
                                const transaction = this.transaction;
                                transactions.add(transaction);
                                transaction.addEventListener('complete', () => {
                                    evidence.completed += 1;
                                });
                                request.addEventListener('success', () => {
                                    evidence.gets += 1;
                                    const blob: Blob = request.result.blob;
                                    const slice = blob.slice.bind(blob);
                                    blob.slice = (start, end, type) => {
                                        const part = slice(start, end, type);
                                        const read = part.arrayBuffer.bind(part);
                                        part.arrayBuffer = async () => {
                                            evidence.reads += 1;
                                            await new Promise<void>((resolve) => {
                                                const channel = new MessageChannel();
                                                channel.port1.onmessage = () => {
                                                    channel.port1.close();
                                                    channel.port2.close();
                                                    resolve();
                                                };
                                                channel.port2.postMessage(null);
                                            });
                                            evidence.taskTurns += 1;
                                            return read();
                                        };
                                        return part;
                                    };
                                });
                            }
                            return request;
                        };
                        IDBObjectStore.prototype.put = function (value, key) {
                            if (this.name === 'assets' && transactions.has(this.transaction)) {
                                evidence.puts += 1;
                            }
                            return key === undefined ? put.call(this, value) : put.call(this, value, key);
                        };
                    }, originalHash);
                },
            });
            let reopenedBodyCompleted = false;
            try {
                await expectDurableOriginal(reopened.page, originalHash, original, windowBytes);
                const repairEvidence = await reopened.page.evaluate(
                    () =>
                        Reflect.get(window, '__folderRepairTransaction') as {
                            gets: number;
                            reads: number;
                            taskTurns: number;
                            puts: number;
                            completed: number;
                        }
                );
                expect(repairEvidence.gets).toBe(1);
                expect(repairEvidence.reads).toBeGreaterThan(0);
                expect(repairEvidence.taskTurns).toBe(repairEvidence.reads);
                expect(repairEvidence.puts).toBe(1);
                expect(repairEvidence.completed).toBe(1);
                await testInfo.attach('folder-repair-transaction', {
                    contentType: 'application/json',
                    body: JSON.stringify(repairEvidence),
                });
                const beatRuler = reopened.page.getByLabel('Beat ruler');
                await beatRuler.click({ position: { x: 48, y: 8 } });
                await reopened.page.evaluate(() => {
                    Reflect.set(window, '__folderPcmPlaybackArmed', true);
                });
                await reopened.page.getByTestId('transport-play').click();
                const observe = () =>
                    reopened.page.evaluate(() => Reflect.get(window, '__folderPcmEvidence') as FolderPcmEvidence);
                await expect.poll(async () => (await observe()).played).not.toBeNull();
                await reopened.page.getByTestId('transport-stop').click();
                const evidence = await observe();
                const expectedRanges = Array.from({ length: Math.ceil(pcm.byteLength / windowBytes) }, (_, index) => [
                    index * windowBytes,
                    Math.min((index + 1) * windowBytes, pcm.byteLength),
                ]);
                // Playback decoding and cache persistence each verify the complete PCM file.
                expect(evidence.ranges).toEqual([...expectedRanges, ...expectedRanges]);
                if (!evidence.played) {
                    throw new Error('The reopened PCM source did not start');
                }
                const { frame, length, sampleRate, samples } = evidence.played;
                expect(length * Float32Array.BYTES_PER_ELEMENT).toBe(pcm.byteLength);
                expect(frame * Float32Array.BYTES_PER_ELEMENT).toBeGreaterThan(windowBytes);
                expect(samples).toEqual(
                    Array.from({ length: 8 }, (_, index) =>
                        pcm.readFloatLE((frame + index) * Float32Array.BYTES_PER_ELEMENT)
                    )
                );
                const decodedSamples = await reopened.page.evaluate(
                    async ({ encoded, rate, frame }) => {
                        const binary = atob(encoded);
                        const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
                        const sourceRate = new DataView(bytes.buffer).getUint32(24, true);
                        const sourceContext = new OfflineAudioContext(1, 1, sourceRate);
                        const decodedAtSourceRate = await sourceContext.decodeAudioData(bytes.buffer);
                        if (decodedAtSourceRate.sampleRate === rate) {
                            return Array.from(decodedAtSourceRate.getChannelData(0).subarray(frame, frame + 8));
                        }
                        // Ingest converts a file decoded at another rate to the
                        // project rate once, with the app's own resampler.
                        const { resampleAudioBuffer } =
                            await import('/src/modules/AudioEngine/repositories/audioDecoding/resampleAudioBuffer.ts');
                        const targetContext = new OfflineAudioContext(1, 1, rate);
                        const converted = await resampleAudioBuffer({
                            buffer: decodedAtSourceRate,
                            targetSampleRate: rate,
                            createBuffer: (channels, length, sampleRate) =>
                                targetContext.createBuffer(channels, length, sampleRate),
                        });
                        return Array.from(converted.getChannelData(0).subarray(frame, frame + 8));
                    },
                    { encoded: original.toString('base64'), rate: sampleRate, frame }
                );
                expect(samples).toEqual(decodedSamples);
                await testInfo.attach('saved-pcm-read-and-playback', {
                    contentType: 'application/json',
                    body: JSON.stringify(evidence),
                });
                await reopened.assertOffline();
                reopenedBodyCompleted = true;
            } finally {
                if (reopenedBodyCompleted) {
                    await reopened.page.close();
                }
            }
        });
    });

    test('advances the playhead during playback and restores it on stop', async ({ page }) => {
        const audioContext = await observeAudioContext(page);
        const assertOffline = await openNewProject(page);
        await createPlayableMidiClip(page);

        const playbackControls = page.getByRole('group', { name: 'Playback controls' });
        const playhead = page.getByTestId('transport-playhead');
        const playheadPosition = async () => (await playhead.innerText()).replaceAll(/\s/g, '');
        const initialPosition = await playheadPosition();
        const play = page.getByTestId('transport-play');
        await audioContext.reset();
        await expect.poll(audioContext.count).toBe(0);
        await expect.poll(audioContext.hasContextMismatch).toBe(false);
        await audioContext.suspend();
        await expect.poll(audioContext.graphState).toBe('suspended');
        await play.click();
        await expect(playbackControls.getByRole('status')).toHaveText('Playing');
        await expect(play).toHaveAccessibleName('Pause');
        await expect.poll(audioContext.graphState).toBe('running');
        await expect.poll(audioContext.hasContextMismatch).toBe(false);
        await expect.poll(audioContext.count).toBeGreaterThan(0);
        await expect.poll(audioContext.lead).toBeGreaterThanOrEqual(0);
        await expect.poll(audioContext.lead).toBeLessThanOrEqual(MAX_SCHEDULED_OSCILLATOR_LEAD_SECONDS);

        await expect.poll(playheadPosition).not.toBe(initialPosition);
        const firstAdvancedPosition = await playheadPosition();
        await expect.poll(playheadPosition).not.toBe(firstAdvancedPosition);

        await page.getByTestId('transport-stop').click();
        await expect(playbackControls.getByRole('status')).toHaveText('Stopped');
        await expect(play).toHaveAccessibleName('Play');
        await expect.poll(playheadPosition).toBe(initialPosition);
        const stoppedPosition = await playheadPosition();
        // oxlint-disable-next-line sourdaw-craft/no-fixed-test-sleep -- Observe that the stopped playhead stays put over time.
        await page.waitForTimeout(250);
        await expect(playheadPosition()).resolves.toBe(stoppedPosition);
        await assertOffline();
    });

    test('undo restores durable project truth before its track edit', async ({ baseURL }, testInfo) => {
        await withExternalProjectPage(testInfo, baseURL, {}, async (page, folderPath) => {
            const assertOffline = await openNewProject(page);
            await useExternalProjectFolder(page, folderPath);
            await renameProject(page, 'Smoke Undo Persistence');

            await addMidiTrack(page);
            const midiTrack = trackList(page).getByText('MIDI 1', { exact: true });
            await expect(midiTrack).toBeVisible();

            const undo = page.getByRole('button', { name: 'Undo', exact: true });
            await expect(undo).toBeEnabled();
            await undo.click();
            await expect(midiTrack).toHaveCount(0);
            await expect(page.getByText('Add your first track')).toBeVisible();

            await page.keyboard.press(`${MODIFIER}+s`);
            await expect(dirtyIndicator(page)).toHaveCount(0);
            await expectCommittedProjectFolder(page, folderPath);
            await startBlankProject(page);
            await assertOffline();

            const reopened = await openSavedProjectInFreshPage(page, 'Smoke Undo Persistence');
            try {
                await expect(reopened.page.getByTestId('project-name')).toHaveText('Smoke Undo Persistence');
                await expect(trackList(reopened.page).getByText('MIDI 1', { exact: true })).toHaveCount(0);
                await expect(reopened.page.getByText('Add your first track')).toBeVisible();
                await reopened.assertOffline();
            } finally {
                await reopened.page.close();
            }
        });
    });
});

test.describe('Crust runtime lifecycle', () => {
    for (const warm of [false, true]) {
        test(`keeps the live chain and history through ${warm ? 'Play before add' : 'cold add'}`, async ({
            page,
        }, testInfo) => {
            test.setTimeout(150_000);
            const errors: string[] = [];
            const pendingErrors: Promise<void>[] = [];
            page.on('pageerror', (error) => errors.push(`${error.name}: ${error.message}`));
            page.on('console', (message) => {
                if (message.type() !== 'error') {
                    return;
                }
                const describeConsoleError = async (): Promise<void> => {
                    const parts = await Promise.all(
                        message.args().map((arg) =>
                            arg.evaluate((value: unknown) => {
                                const seen = new WeakSet<object>();
                                function describe(item: unknown): string {
                                    if (typeof item !== 'object' || item === null) {
                                        return String(item);
                                    }
                                    if (seen.has(item)) {
                                        return '[circular]';
                                    }
                                    seen.add(item);
                                    if (item instanceof Error) {
                                        const nested = item instanceof AggregateError ? item.errors.map(describe) : [];
                                        return [item.name, item.message, item.cause && describe(item.cause), ...nested]
                                            .filter(Boolean)
                                            .join(': ');
                                    }
                                    return Object.prototype.toString.call(item);
                                }
                                return describe(value);
                            })
                        )
                    );
                    errors.push(`${message.text()} ${parts.join(' ')}`);
                };
                pendingErrors.push(describeConsoleError());
            });
            const assertOffline = await openNewProject(page);
            await addMidiTrack(page);
            const readState = () =>
                page.evaluate(async () => {
                    const { trackStore } = await import('/src/modules/Arrangement/stores/index.ts');
                    const audio = await import('/src/modules/AudioEngine/useCases/index.ts');
                    const { undoHistoryStore } = await import('/src/modules/Command/stores/index.ts');
                    const trackId = trackStore.value?.selectedTrackId;
                    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
                    const strip = trackId ? audio.getTrackStrip(trackId) : undefined;
                    const entries = (items: NonNullable<typeof undoHistoryStore.value>['past']) =>
                        items.map((entry) => ({
                            id: entry.id,
                            action: entry.kind === 'action' ? entry.action.type : null,
                            deviceId:
                                entry.kind === 'action' && entry.action.type === 'addDevice'
                                    ? entry.action.payload.deviceId
                                    : null,
                        }));
                    return {
                        trackId,
                        stripExists: strip !== undefined,
                        devices: track?.devices.map(({ id, type }) => ({ id, type })) ?? [],
                        nodes:
                            strip?.deviceNodes.map((node) => ({
                                id: node.deviceId,
                                type: node.type,
                                ready: node.controller?.ready === true,
                                worklet: node.inputNode instanceof AudioWorkletNode,
                                nativeControls: Boolean(node.nativeDspControls),
                            })) ?? [],
                        readiness: audio.readAudioEngine().getDeviceReadinessDiagnostics().devices,
                        past: entries(undoHistoryStore.value?.past ?? []),
                        future: entries(undoHistoryStore.value?.future ?? []),
                    };
                });
            const before = await readState();
            expect(before.trackId).toBeTruthy();
            expect(before.devices.map(({ type }) => type)).toEqual(['builtin-synth']);
            if (warm) {
                await page.getByRole('button', { name: 'Play', exact: true }).click();
                await expect(page.getByRole('group', { name: 'Playback controls' }).getByRole('status')).toHaveText(
                    'Playing'
                );
            }
            const preAdd = await readState();
            const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
            await inspector.getByRole('button', { name: 'Add device' }).click();
            await page.getByRole('menuitem', { name: /^Crust$/ }).click();
            await expect
                .poll(async () => (await readState()).devices.filter(({ type }) => type === 'crust').length)
                .toBe(1);
            await expect.poll(async () => (await readState()).past.at(-1)?.action).toBe('addDevice');
            const added = await readState();
            const deviceId = added.devices.find(({ type }) => type === 'crust')!.id;
            const entry = added.past.at(-1);
            expect(entry).toMatchObject({ action: 'addDevice', deviceId });
            expect(added.devices).toEqual([...before.devices, { id: deviceId, type: 'crust' }]);
            const expectReady = async () => {
                await expect
                    .poll(async () => {
                        const state = await readState();
                        return {
                            devices: state.devices,
                            nodes: state.nodes,
                            readiness: state.readiness.find((device) => device.deviceId === deviceId),
                        };
                    })
                    .toMatchObject({
                        devices: [...before.devices, { id: deviceId, type: 'crust' }],
                        nodes: [{ id: deviceId, type: 'crust', ready: true, worklet: true, nativeControls: true }],
                        readiness: { deviceId, deviceType: 'crust', status: 'ready', failureStage: null },
                    });
                const result = await page.evaluate(async () => {
                    const audio = await import('/src/modules/AudioEngine/useCases/index.ts');
                    return audio.waitForDevices();
                });
                expect(result.status).toBe('ready');
            };
            await expectReady();
            const afterAdd = await readState();
            const undo = page.getByRole('button', { name: 'Undo', exact: true });
            await expect(undo).toBeEnabled();
            await undo.click();
            await expect
                .poll(async () => {
                    const state = await readState();
                    return { devices: state.devices, nodes: state.nodes, future: state.future.at(-1) };
                })
                .toEqual({ devices: before.devices, nodes: [], future: entry });
            const afterUndo = await readState();
            const redo = page.getByRole('button', { name: 'Redo', exact: true });
            await expect(redo).toBeEnabled();
            await redo.click();
            await expect.poll(async () => (await readState()).past.at(-1)).toEqual(entry);
            await expectReady();
            const afterRedo = await readState();
            await testInfo.attach('crust-runtime-phases', {
                body: JSON.stringify({ warm, preAdd, afterAdd, afterUndo, afterRedo }, null, 2),
                contentType: 'application/json',
            });
            await expect(page.getByText(/requires runtime retry or repair/i)).toHaveCount(0);
            await assertOffline();
            await Promise.all(pendingErrors);
            expect(errors).toEqual([]);
        });
    }
});
