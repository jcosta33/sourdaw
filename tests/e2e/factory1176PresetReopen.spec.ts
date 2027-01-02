import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace, wait_for_launch_first_paint, wait_for_workspace_ready } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';
const PROJECT_NAME = 'Factory 1176 preset round trip';
const PRESET_PARAMETERS = { ratio: 20, threshold: -30, attack: 0.001, release: 0.05 };

async function readPresetState(page: Page, trackId: string) {
    return page.evaluate(
        async ({ entryPath, trackId }) => {
            const { arrangement, audio, crdt, project }: typeof import('./persistedHydrationEntry') = await import(
                entryPath
            );
            type Track = NonNullable<typeof arrangement.trackStore.value>['tracks'][number];
            const document = crdt.getCrdtDoc<{ tracks?: { tracks: Track[] } }>('root');
            const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
            const devices = track?.devices ?? [];
            const device = devices.at(0);
            const output = device ? audio.getDeviceOutputNode(device.id) : null;
            const worklet = output instanceof AudioWorkletNode;
            const parameters: Record<string, number> = {};
            const addresses: string[] = [];
            if (worklet) {
                for (const [address, parameter] of output.parameters) {
                    addresses.push(address);
                    const name = address.split('/').at(-1);
                    if (name) {
                        if (Object.hasOwn(parameters, name)) {
                            throw new Error(`Duplicate Faust parameter address for ${name}`);
                        }
                        parameters[name] = parameter.value;
                    }
                }
            }
            return {
                projectId: project.projectStore.value?.projectId,
                trackId: track?.id,
                trackName: track?.name,
                devices,
                rawDevices: document?.tracks?.tracks.find((candidate) => candidate.id === trackId)?.devices,
                worklet,
                parameters,
                addresses,
            };
        },
        { entryPath: ENTRY, trackId }
    );
}

async function expectPreset(page: Page, trackId: string, deviceId: string): Promise<void> {
    const expectedDevice = {
        id: deviceId,
        type: 'faust-1176-compressor',
        name: 'Drum Smash',
        parameterValues: PRESET_PARAMETERS,
    };
    await expect
        .poll(
            async () => {
                const state = await readPresetState(page, trackId);
                return { devices: state.devices, rawDevices: state.rawDevices, worklet: state.worklet };
            },
            { timeout: 60_000 }
        )
        .toMatchObject({ devices: [expectedDevice], rawDevices: [expectedDevice], worklet: true });
    const state = await readPresetState(page, trackId);
    expect(state.devices).toHaveLength(1);
    expect(state.rawDevices).toHaveLength(1);
    for (const [name, value] of Object.entries(PRESET_PARAMETERS)) {
        await expect.poll(async () => (await readPresetState(page, trackId)).parameters[name]).toBeCloseTo(value, 6);
    }

    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByTestId(`device-card-${deviceId}`).click();
    const ratio = inspector.getByRole('slider', { name: 'Ratio', exact: true });
    const threshold = inspector.getByRole('slider', { name: 'Threshold', exact: true });
    const attack = inspector.getByRole('slider', { name: 'Attack', exact: true });
    const release = inspector.getByRole('slider', { name: 'Release', exact: true });
    await expect(ratio).toBeVisible();
    await expect(ratio).toHaveAttribute('aria-valuenow', '20');
    await expect(threshold).toBeVisible();
    await expect(threshold).toHaveAttribute('aria-valuetext', '-30.0 dB');
    await expect(attack).toBeVisible();
    await expect(inspector.getByText('1.00000 ms', { exact: true })).toBeVisible();
    await expect(release).toBeVisible();
    await expect(inspector.getByText('0.050 s', { exact: true })).toBeVisible();
}

async function prepareFolderReopen(page: Page, origin: string, projectId: string) {
    const response = await page.goto(new URL('/legal/SOURDAW-NOTICE.txt', origin).toString());
    if (!response) {
        throw new Error('The fresh realm did not load its neutral document');
    }
    expect(response.ok()).toBe(true);
    expect(response.headers()['content-type']).toMatch(/^text\/plain(?:;|$)/);

    return page.evaluate(
        async ({ projectId, projectName }) => {
            const raw = localStorage.getItem('sourdaw-recent-projects');
            const stored: unknown = raw === null ? null : JSON.parse(raw);
            const entries: unknown =
                typeof stored === 'object' && stored !== null && 'json' in stored ? stored.json : stored;
            if (!Array.isArray(entries)) {
                throw new TypeError('The Recent project index is unreadable');
            }
            const recent: unknown = entries.find(
                (entry: unknown) =>
                    typeof entry === 'object' && entry !== null && 'name' in entry && entry.name === projectName
            );
            if (typeof recent !== 'object' || recent === null || !('key' in recent) || typeof recent.key !== 'string') {
                throw new Error('The saved factory-preset project has no Recent entry');
            }
            const recentKey = `recent:${recent.key}`;
            const database = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open('sourdaw-project-directory-bindings');
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error ?? new Error('Folder bindings could not be opened'));
                request.onblocked = () => reject(new Error('Folder binding open was blocked'));
            });
            let documentBytes: number;
            try {
                const binding = await new Promise<unknown>((resolve, reject) => {
                    const transaction = database.transaction('directories', 'readonly');
                    const request = transaction.objectStore('directories').get(recentKey);
                    transaction.oncomplete = () => resolve(request.result);
                    transaction.onabort = () => reject(transaction.error ?? new Error('Folder binding read failed'));
                });
                if (
                    typeof binding !== 'object' ||
                    binding === null ||
                    !('projectId' in binding) ||
                    binding.projectId !== projectId ||
                    !('root' in binding) ||
                    !(binding.root instanceof FileSystemDirectoryHandle)
                ) {
                    throw new Error('The saved project lost its real directory binding');
                }
                if ((await binding.root.queryPermission({ mode: 'read' })) !== 'granted') {
                    throw new Error('The saved directory is not readable');
                }
                const projects = await binding.root.getDirectoryHandle('projects');
                const directory = await projects.getDirectoryHandle(projectId);
                const manifestFile = await (await directory.getFileHandle('manifest.json')).getFile();
                const manifest: unknown = JSON.parse(await manifestFile.text());
                if (
                    typeof manifest !== 'object' ||
                    manifest === null ||
                    !('projectId' in manifest) ||
                    manifest.projectId !== projectId ||
                    !('document' in manifest) ||
                    typeof manifest.document !== 'object' ||
                    manifest.document === null ||
                    !('path' in manifest.document) ||
                    typeof manifest.document.path !== 'string'
                ) {
                    throw new Error('The saved folder does not contain this project document');
                }
                documentBytes = (await (await directory.getFileHandle(manifest.document.path)).getFile()).size;
                if (documentBytes === 0) {
                    throw new Error('The saved project document is empty');
                }
                await new Promise<void>((resolve, reject) => {
                    const transaction = database.transaction('directories', 'readwrite');
                    const store = transaction.objectStore('directories');
                    store.clear();
                    store.put(binding, recentKey);
                    transaction.oncomplete = () => resolve();
                    transaction.onabort = () => reject(transaction.error ?? new Error('Binding preparation failed'));
                });
            } finally {
                database.close();
            }

            for (const name of ['sourdaw-crdt-docs', 'sourdaw-projects']) {
                await new Promise<void>((resolve, reject) => {
                    const request = indexedDB.deleteDatabase(name);
                    request.onsuccess = () => resolve();
                    request.onerror = () => reject(request.error ?? new Error(`Could not remove cached ${name}`));
                    request.onblocked = () => reject(new Error(`Cached ${name} remains open`));
                });
            }
            localStorage.removeItem('sourdaw-project');
            const databases = await indexedDB.databases();
            return {
                projectId,
                recentKey,
                documentBytes,
                cachedDatabases: databases
                    .map((entry) => entry.name)
                    .filter((name) => name === 'sourdaw-crdt-docs' || name === 'sourdaw-projects'),
            };
        },
        { projectId, projectName: PROJECT_NAME }
    );
}

test('factory 1176 preset controls and worklet parameters survive a fresh-realm folder reopen', async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await setupWorkspace(page, { clearLocalStorage: false });
    await launch_new_project(page);
    await chooseProjectDirectory(page);
    await page.getByRole('button', { name: 'Audio Record or import', exact: true }).click();
    const row = page.getByRole('grid', { name: 'Track list' }).getByRole('row').filter({ hasText: 'Audio 1' });
    await row.click({ position: { x: 8, y: 8 } });
    const armId = await row.locator('[data-testid^="track-arm-"]').getAttribute('data-testid');
    if (!armId?.startsWith('track-arm-')) {
        throw new Error('The new Audio track has no observable identity');
    }
    const trackId = armId.slice('track-arm-'.length);
    expect((await readPresetState(page, trackId)).devices).toEqual([]);

    const browser = page.getByRole('complementary', { name: 'Browser panel' });
    await browser.getByRole('tab', { name: 'Effects', exact: true }).click();
    await browser.getByRole('searchbox', { name: 'Search browser', exact: true }).fill('Drum Bus Smash');
    const preset = browser.getByRole('button', { name: 'Drum Bus Smash', exact: true });
    await expect(preset).toHaveCount(1);
    await preset.click();
    await expect.poll(async () => (await readPresetState(page, trackId)).devices.length).toBe(1);
    const inserted = await readPresetState(page, trackId);
    const device = inserted.devices.at(0);
    if (!device) {
        throw new Error('The factory preset did not create its device');
    }
    const deviceId = device.id;
    const projectId = inserted.projectId;
    if (!projectId) {
        throw new Error('The factory preset has no active project identity');
    }
    await expectPreset(page, trackId, deviceId);

    await page.getByTestId('project-name').click();
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
    const name = page.locator('input:focus');
    await name.fill(PROJECT_NAME);
    await name.press('Enter');
    await page.keyboard.press(`${MODIFIER}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill('Save Project');
    await page.getByRole('option', { name: /^Save ProjectSave project to local storage/ }).click();
    await expect(page.getByTitle('Unsaved changes')).toHaveCount(0);
    const saved = await readPresetState(page, trackId);
    const context = page.context();
    const origin = new URL('/', page.url()).toString();
    await page.close();

    const preparation = await context.newPage();
    let folder: Awaited<ReturnType<typeof prepareFolderReopen>>;
    try {
        folder = await prepareFolderReopen(preparation, origin, projectId);
        expect(folder.cachedDatabases).toEqual([]);
        expect(folder.documentBytes).toBeGreaterThan(0);
    } finally {
        await preparation.close();
    }

    const reopened = await context.newPage();
    try {
        await reopened.setViewportSize({ width: 1600, height: 1000 });
        await reopened.goto(origin);
        await wait_for_launch_first_paint(reopened);
        await reopened.getByRole('button', { name: `Open recent project ${PROJECT_NAME}`, exact: true }).click();
        await wait_for_workspace_ready(reopened);
        await expect(reopened.getByTestId('project-name')).toHaveText(PROJECT_NAME);
        const restoredRow = reopened
            .getByRole('grid', { name: 'Track list' })
            .getByRole('row')
            .filter({
                has: reopened.getByTestId(`track-arm-${trackId}`),
            });
        await restoredRow.click({ position: { x: 8, y: 8 } });
        await expectPreset(reopened, trackId, deviceId);
        const restored = await readPresetState(reopened, trackId);
        expect(restored.projectId).toBe(projectId);
        expect(restored.trackId).toBe(trackId);
        expect(restored.trackName).toBe(saved.trackName);
        expect(restored.devices).toEqual(saved.devices);
        expect(restored.rawDevices).toEqual(saved.rawDevices);
        await test.info().attach('factory-1176-folder-reopen-state', {
            body: Buffer.from(JSON.stringify({ inserted, saved, folder, restored }, null, 2)),
            contentType: 'application/json',
        });
    } finally {
        await reopened.close();
    }
});
