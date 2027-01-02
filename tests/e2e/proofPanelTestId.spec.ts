import { chooseProjectDirectory } from './chosenProjectDirectory';
import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace, wait_for_launch_first_paint, wait_for_workspace_ready } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

// Proof is a mastering effect added via the inspector Add-device menu on a
// track. The previous version of this spec opened the panel via browser search
// (Proof is not in the browser) and silently skipped every assertion behind
// `if (await …isVisible())` guards, so a regression that broke the add flow
// turned the tests into no-ops. This version asserts the real add state change
// directly: the Bypass-button count rises by one and a `Bypass Proof` toggle
// appears — the same contract the rewritten Crust/Dutch Oven tests assert.
test.describe('Proof device — add to chain', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.keyboard.press(`${MOD}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();
    });

    test('Adding Proof creates a bypassable device card in the chain', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        const devices_before = await inspector.getByRole('button', { name: /^Bypass /i }).count();

        await inspector.getByRole('button', { name: 'Add device' }).click();
        await page.getByRole('menuitem', { name: /^Proof$/ }).click();

        // A Proof device card is added — count rises by one and the bypass
        // toggle is present, where the panel-open guards used to hide a failure.
        await expect(inspector.getByRole('button', { name: /^Bypass Proof$/i })).toBeVisible();
        const devices_after = await inspector.getByRole('button', { name: /^Bypass /i }).count();
        expect(devices_after).toBe(devices_before + 1);
    });

    test('named sections remain reachable and preserve the mastering ceiling', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await inspector.getByRole('button', { name: 'Add device' }).click();
        await page.getByRole('menuitem', { name: /^Proof$/ }).click();
        await expect(inspector.getByRole('button', { name: /^Bypass Proof$/i })).toBeVisible();
        await inspector.getByText('Proof', { exact: false }).first().click();

        const selector = page.getByRole('tablist', { name: 'Proof editor sections' });
        const ceiling = page.getByRole('slider', { name: 'Master limiter ceiling', exact: true });
        await expect(ceiling).toBeVisible();
        const before = await ceiling.getAttribute('aria-valuenow');
        if (before === null) {
            throw new Error('Proof ceiling has no current value');
        }
        for (const section of ['Chain', 'EQ', 'Dynamics', 'Imager', 'Exciter', 'Limiter', 'Metering']) {
            const tab = selector.getByRole('tab', { name: section, exact: true });
            await tab.click();
            await expect(tab).toHaveAttribute('aria-selected', 'true');
            await expect(page.getByRole('region', { name: `${section} controls`, exact: true })).toBeVisible();
            await expect(ceiling).toHaveAttribute('aria-valuenow', before);
        }
        await expect(page.getByRole('region', { name: 'Chain controls', exact: true })).toHaveCount(0);
        await selector.getByRole('tab', { name: 'Chain', exact: true }).click();
        const chainControls = page.getByRole('region', { name: 'Chain controls', exact: true });
        const stages = chainControls.getByRole('button', { name: / module$/ });
        const expectedPressed = ['true', 'true', 'true', 'false', 'true'] as const;
        await expect(stages).toHaveText(['EQ', 'Dynamics', 'Imager', 'Exciter', 'Limiter']);
        for (const [index, pressed] of expectedPressed.entries()) {
            await expect(stages.nth(index)).toHaveAttribute('aria-pressed', pressed);
        }
        await chainControls.getByRole('button', { name: 'Move Dynamics later in the chain' }).click();
        await expect(page.getByRole('status').filter({ hasText: 'Signal chain order:' })).toHaveText(
            'Signal chain order: EQ, Imager, Dynamics, Exciter, Limiter'
        );
        await expect(stages).toHaveText(['EQ', 'Imager', 'Dynamics', 'Exciter', 'Limiter']);
        for (const [index, pressed] of expectedPressed.entries()) {
            await expect(stages.nth(index)).toHaveAttribute('aria-pressed', pressed);
        }
        const dynamics = selector.getByRole('tab', { name: 'Dynamics', exact: true });
        await dynamics.click();
        await expect(dynamics).toHaveAttribute('aria-selected', 'true');
        await expect(selector.getByRole('tab', { selected: true })).toHaveCount(1);
        await expect(page.getByRole('region', { name: 'Dynamics controls', exact: true })).toBeVisible();
        await expect(ceiling).toHaveAttribute('aria-valuenow', before);
    });

    test('saved ceiling survives reopening while section selection is transient', async ({ page }) => {
        test.setTimeout(120_000);
        const name = 'Proof mastering round trip';
        const projectNameControl = page.getByTestId('project-name');
        await expect(projectNameControl).toBeVisible();
        await expect(projectNameControl).toHaveText('Untitled Project');
        await expect(page.getByTitle('Unsaved changes')).toBeVisible();
        await chooseProjectDirectory(page);
        await projectNameControl.click();
        await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
        const projectName = page.locator('input:focus');
        await projectName.fill(name);
        await projectName.press('Enter');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await inspector.getByRole('button', { name: 'Add device' }).click();
        await page.getByRole('menuitem', { name: /^Proof$/ }).click();
        await expect(inspector.getByRole('button', { name: /^Bypass Proof$/i })).toBeVisible();
        await inspector.getByText('Proof', { exact: false }).first().click();

        const selector = page.getByRole('tablist', { name: 'Proof editor sections' });
        await selector.getByRole('tab', { name: 'Metering', exact: true }).click();
        await expect(page.getByRole('region', { name: 'Metering controls', exact: true })).toBeVisible();
        const ceiling = page.getByRole('slider', { name: 'Master limiter ceiling', exact: true });
        const prior = await ceiling.getAttribute('aria-valuenow');
        if (prior === null) {
            throw new Error('Proof ceiling has no current value');
        }
        await ceiling.press('ArrowLeft');
        await expect(ceiling).not.toHaveAttribute('aria-valuenow', prior);
        const savedCeiling = await ceiling.getAttribute('aria-valuenow');
        if (savedCeiling === null) {
            throw new Error('Proof ceiling has no saved value');
        }
        await page.getByRole('button', { name: 'Close Proof', exact: true }).click();
        await page.keyboard.press(`${MOD}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Save Project');
        await page.getByRole('option', { name: /^Save ProjectSave project to local storage/ }).click();
        await expect(page.getByTitle('Unsaved changes')).toHaveCount(0);

        const context = page.context();
        const origin = new URL('/', page.url()).toString();
        await page.close();
        const reopened = await context.newPage();
        try {
            // Remove the live CRDT recovery copy in this isolated browser profile,
            // so the recent-project card must read the explicitly saved snapshot.
            // A static same-origin document keeps the app from reopening the DB,
            // on both development and production servers.
            const neutralDocument = await reopened.goto(new URL('/legal/SOURDAW-NOTICE.txt', origin).toString());
            if (neutralDocument === null) {
                throw new Error('The saved-project test did not load its neutral document');
            }
            expect(neutralDocument.ok()).toBe(true);
            expect(neutralDocument.headers()['content-type']).toMatch(/^text\/plain(?:;|$)/);
            // The folder must be the reopen source: drop the live CRDT copy, the named snapshot
            // the recent load falls back to, and any `last` bookmark so boot cannot preload it.
            await reopened.evaluate(async (projectName) => {
                const deleteRecord = (databaseName: string, storeName: string, key: string) =>
                    new Promise<void>((resolve, reject) => {
                        const request = indexedDB.open(databaseName);
                        request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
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
                            transaction.onerror = () =>
                                reject(transaction.error ?? new Error('IndexedDB record delete failed'));
                            transaction.onabort = () =>
                                reject(transaction.error ?? new Error('IndexedDB record delete aborted'));
                        };
                    });
                await new Promise<void>((resolve, reject) => {
                    const request = indexedDB.deleteDatabase('sourdaw-crdt-docs');
                    request.onsuccess = () => resolve();
                    request.onerror = () => reject(request.error ?? new Error('IndexedDB delete failed'));
                    request.onblocked = () => reject(new Error('IndexedDB delete was blocked'));
                });
                const rawIndex = localStorage.getItem('sourdaw-recent-projects');
                const storedIndex: unknown = rawIndex === null ? null : JSON.parse(rawIndex);
                const entries: unknown =
                    typeof storedIndex === 'object' && storedIndex !== null && 'json' in storedIndex
                        ? storedIndex.json
                        : storedIndex;
                const entry = (Array.isArray(entries) ? entries : []).find(
                    (candidate): candidate is { name: string; key: string } =>
                        typeof candidate === 'object' &&
                        candidate !== null &&
                        'name' in candidate &&
                        'key' in candidate &&
                        candidate.name === projectName &&
                        typeof candidate.key === 'string'
                );
                if (!entry) {
                    throw new Error(`No recent project entry is named ${projectName}`);
                }
                await deleteRecord('sourdaw-projects', 'projects', entry.key);
                await deleteRecord('sourdaw-project-directory-bindings', 'directories', 'last');
            }, name);
            // A handle restored from an earlier session lost its grant; the browser re-asks during
            // the user's click. The persistent profile keeps the grant, so force the prompt state.
            await reopened.addInitScript(() => {
                if (typeof FileSystemDirectoryHandle === 'undefined') {
                    return;
                }
                const prototype = FileSystemDirectoryHandle.prototype;
                const queryPermission = prototype.queryPermission;
                prototype.queryPermission = async function (options?: FileSystemHandlePermissionDescriptor) {
                    const state = await queryPermission.call(this, options);
                    return state === 'granted' ? 'prompt' : state;
                };
                prototype.requestPermission = async function () {
                    const key = '__sourdawFolderGrantRequests';
                    Reflect.set(window, key, Number(Reflect.get(window, key) ?? 0) + 1);
                    return 'granted';
                };
            });
            await reopened.goto(origin);
            await wait_for_launch_first_paint(reopened);
            await reopened.getByRole('button', { name: `Open recent project ${name}`, exact: true }).click();
            await wait_for_workspace_ready(reopened);
            await expect(reopened.getByTestId('project-name')).toHaveText(name);
            expect(
                await reopened.evaluate(() => Number(Reflect.get(window, '__sourdawFolderGrantRequests') ?? 0))
            ).toBeGreaterThan(0);

            // Track selection is transient and a folder reopen starts from no selection, so select
            // the saved track explicitly and require its device chain before opening the device.
            const restoredTrackList = reopened.getByRole('grid', { name: /Track list/i });
            await restoredTrackList.getByText('MIDI 1', { exact: true }).click({ position: { x: 4, y: 6 } });
            const restoredInspector = reopened.getByRole('complementary', { name: 'Inspector panel' });
            const restoredProof = restoredInspector.getByText('Proof', { exact: false }).first();
            await expect(restoredProof).toBeVisible({ timeout: 15_000 });
            await restoredProof.click();
            const restoredSelector = reopened.getByRole('tablist', { name: 'Proof editor sections' });
            await expect(restoredSelector.getByRole('tab', { name: 'Chain', exact: true })).toHaveAttribute(
                'aria-selected',
                'true'
            );
            await expect(reopened.getByRole('region', { name: 'Chain controls', exact: true })).toBeVisible();
            await restoredSelector.getByRole('tab', { name: 'Metering', exact: true }).click();
            await expect(reopened.getByRole('region', { name: 'Metering controls', exact: true })).toBeVisible();
            await expect(reopened.getByRole('slider', { name: 'Master limiter ceiling', exact: true })).toHaveAttribute(
                'aria-valuenow',
                savedCeiling
            );
        } finally {
            await reopened.close();
        }
    });
});
