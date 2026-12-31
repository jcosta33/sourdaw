import { type Page } from '@playwright/test';

import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';
import {
    add_midi_track,
    launch_new_project,
    setupWorkspace,
    wait_for_launch_first_paint,
    wait_for_workspace_ready,
} from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const PROJECT_NAME = 'Dutch Oven keyboard round trip';

async function openDutchOven(page: Page): Promise<void> {
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByText('Dutch Oven', { exact: false }).first().click();
    await expect(page.getByRole('region', { name: 'Dutch Oven controls' })).toBeVisible();
}

async function saveProject(page: Page): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill('Save Project');
    await page.getByRole('option', { name: /^Save ProjectSave project to local storage/ }).click();
    await expect(page.getByTitle('Unsaved changes')).toHaveCount(0);
}

async function clearCrdtDatabase(page: Page): Promise<void> {
    await page.evaluate(async (databaseName) => {
        await new Promise<void>((resolve, reject) => {
            const request = indexedDB.deleteDatabase(databaseName);
            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error ?? new Error('IndexedDB delete failed'));
            request.onblocked = () => reject(new Error('IndexedDB delete was blocked'));
        });
    }, 'sourdaw-crdt-docs');
}

async function recentProjectKey(page: Page, name: string): Promise<string> {
    return page.evaluate(
        ({ name, recentProjectsKey }) => {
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
        { name, recentProjectsKey: 'sourdaw-recent-projects' }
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

async function prepareFreshRealmForFolderReopen(page: Page, appRootUrl: string, name: string): Promise<string> {
    const neutralDocument = await page.goto(new URL('/legal/SOURDAW-NOTICE.txt', appRootUrl).toString());
    if (neutralDocument === null) {
        throw new Error('The saved-project test did not load its neutral document');
    }
    expect(neutralDocument.ok()).toBe(true);
    expect(neutralDocument.headers()['content-type']).toMatch(/^text\/plain(?:;|$)/);
    const key = await recentProjectKey(page, name);
    await clearCrdtDatabase(page);
    await deleteProjectRecord(page, 'sourdaw-projects', 'projects', key);
    await deleteProjectRecord(page, 'sourdaw-project-directory-bindings', 'directories', 'last');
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

test('Dutch Oven keyboard decay EQ edits survive a project reopen', async ({ page }) => {
    test.setTimeout(120_000);
    await setupWorkspace(page, { clearLocalStorage: false });
    await launch_new_project(page);
    await add_midi_track(page);
    await chooseProjectDirectory(page);

    await page.getByTestId('project-name').click();
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
    const projectName = page.locator('input:focus');
    await projectName.fill(PROJECT_NAME);
    await projectName.press('Enter');

    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByRole('button', { name: 'Add device' }).click();
    await page.getByRole('menuitem', { name: /^Dutch Oven$/ }).click();
    await expect(inspector.getByRole('button', { name: /^Bypass Dutch Oven$/i })).toBeVisible();
    await openDutchOven(page);

    const panel = page.getByRole('region', { name: 'Dutch Oven controls' });
    const plate = panel.getByRole('group', { name: 'Reverb algorithm' }).getByRole('button', { name: 'Plate' });
    await plate.focus();
    await page.keyboard.press('Space');
    await expect(plate).toHaveAttribute('aria-pressed', 'true');

    const sections = panel.getByRole('navigation', { name: 'Dutch Oven settings' });
    const decay = sections.getByRole('button', { name: 'Decay EQ' });
    await sections.getByRole('button', { name: 'Tone' }).focus();
    await page.keyboard.press('Tab');
    await expect(decay).toBeFocused();
    await page.keyboard.press('Space');

    const freeze = panel.getByRole('button', { name: 'Freeze', exact: true });
    await freeze.focus();
    await page.keyboard.press('Space');
    await expect(freeze).toHaveAttribute('aria-pressed', 'true');
    const band = panel.getByRole('slider', { name: 'Decay EQ Mid' });
    await expect(band).toBeDisabled();

    const fdn = panel.getByRole('group', { name: 'Reverb algorithm' }).getByRole('button', { name: 'FDN 8' });
    await fdn.focus();
    await page.keyboard.press('Space');
    await expect(fdn).toHaveAttribute('aria-pressed', 'true');
    await expect(band).toBeEnabled();

    await sections.getByRole('button', { name: 'Tone' }).focus();
    await page.keyboard.press('Tab');
    await expect(decay).toBeFocused();
    await page.keyboard.press('Space');
    await band.focus();
    const initial = await band.inputValue();
    await page.keyboard.press('ArrowRight');
    await expect(band).not.toHaveValue(initial);
    const edited = await band.inputValue();
    await saveProject(page);

    const context = page.context();
    const origin = new URL('/', page.url()).toString();
    await page.close();

    const preparation = await context.newPage();
    try {
        await prepareFreshRealmForFolderReopen(preparation, origin, PROJECT_NAME);
    } finally {
        await preparation.close();
    }

    const reopened = await context.newPage();
    try {
        await reopened.goto(origin);
        await wait_for_launch_first_paint(reopened);
        await reopened.getByRole('button', { name: `Open recent project ${PROJECT_NAME}`, exact: true }).click();
        await wait_for_workspace_ready(reopened);
        await expect(reopened.getByTestId('project-name')).toHaveText(PROJECT_NAME);

        const tracks = reopened.getByRole('grid', { name: /Track list/i });
        await tracks.getByText('MIDI 1', { exact: true }).click({ position: { x: 4, y: 6 } });
        await openDutchOven(reopened);
        const restoredPanel = reopened.getByRole('region', { name: 'Dutch Oven controls' });
        const restoredFdn = restoredPanel
            .getByRole('group', { name: 'Reverb algorithm' })
            .getByRole('button', { name: 'FDN 8' });
        await expect(restoredFdn).toHaveAttribute('aria-pressed', 'true');
        const restoredDecay = restoredPanel
            .getByRole('navigation', { name: 'Dutch Oven settings' })
            .getByRole('button', { name: 'Decay EQ' });
        await restoredDecay.focus();
        await reopened.keyboard.press('Space');
        await expect(restoredPanel.getByRole('button', { name: 'Freeze', exact: true })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        const restoredBand = restoredPanel.getByRole('slider', { name: 'Decay EQ Mid' });
        await expect(restoredBand).toHaveValue(edited);
        await restoredBand.focus();
        await reopened.keyboard.press('ArrowLeft');
        await expect(restoredBand).not.toHaveValue(edited);
    } finally {
        await reopened.close();
    }
});
