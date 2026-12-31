import { type Page } from '@playwright/test';

import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const SOURCES = [
    { name: 'Audio 1', position: 30, tap: 'PRE' },
    { name: 'Audio 2', position: 70, tap: 'POST' },
    { name: 'Audio 3', position: 0, tap: 'POST' },
] as const;
const INSPECTOR_TAP_LABELS = { PRE: 'Pre', POST: 'Post' } as const;
const MIXER_ROW_NAMES = { PRE: 'Bus 1, pre-fader', POST: 'Bus 1' } as const;

async function addAudioTrack(page: Page, count: number): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    const palette = page.getByTestId('command-palette-input');
    await palette.fill('Add Audio Track');
    await page.getByRole('option', { name: 'Add Audio Track', exact: true }).click();
    await expect(
        page
            .getByRole('grid', { name: /Track list/i })
            .first()
            .getByRole('row')
    ).toHaveCount(count);
}

async function showMixerSends(page: Page): Promise<void> {
    const dock = page.getByTestId('toggle-bottom-dock');
    if ((await dock.getAttribute('aria-pressed')) !== 'true') {
        await dock.click();
    }
    await page.getByRole('tablist', { name: 'Bottom dock' }).getByRole('tab', { name: 'Mixer', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Mixer panel' })).toBeVisible();

    await page.getByRole('button', { name: 'Mixer options', exact: true }).click();
    const sends = page.getByRole('menuitemcheckbox', { name: 'Sends', exact: true });
    if ((await sends.getAttribute('aria-checked')) !== 'true') {
        await sends.click();
    }
    await expect(sends).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
}

async function showInspector(page: Page): Promise<void> {
    const toggle = page.getByTestId('toggle-inspector');
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') {
        await toggle.click();
    }
    await expect(page.getByRole('complementary', { name: 'Inspector panel' })).toBeVisible();
}

async function selectSource(page: Page, id: string): Promise<void> {
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await tracks.locator(`[data-track-id="${id}"]`).click();
    await showInspector(page);
}

async function channelId(page: Page, name: string): Promise<string> {
    const channel = page.getByRole('region', { name: 'Mixer panel' }).getByRole('row', {
        name: `${name} channel`,
        exact: true,
    });
    const testId = await channel.getAttribute('data-testid');
    expect(testId).toMatch(/^channel-.+/);
    if (testId === null) {
        throw new Error(`Missing channel identity for ${name}`);
    }
    return testId.slice('channel-'.length);
}

async function expectSend(page: Page, id: string, position: number, tap: 'PRE' | 'POST'): Promise<void> {
    const channel = page.getByTestId(`channel-${id}`);
    await expect(channel.getByRole('slider', { name: 'Send to Bus 1', exact: true })).toHaveAttribute(
        'aria-valuenow',
        String(position)
    );
    await expect(channel.getByRole('group', { name: MIXER_ROW_NAMES[tap], exact: true })).toBeVisible();

    await selectSource(page, id);
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await expect(inspector.getByRole('button', { name: 'Add send', exact: true })).toBeVisible();
    // A source left at zero was never sent, so the Inspector lists no send for it.
    const inspectorTaps = position === 0 ? [] : [INSPECTOR_TAP_LABELS[tap]];
    const slider = inspector.getByRole('slider', { name: 'Send to Bus 1', exact: true });
    await expect(slider).toHaveCount(inspectorTaps.length);
    await expect(slider.and(inspector.locator(`[aria-valuenow="${position}"]`))).toHaveCount(inspectorTaps.length);
    await expect(inspector.getByRole('button', { name: /Toggle send to Bus 1 .*-fader/ })).toHaveText(inspectorTaps);
}

test('startup reload restores distinct saved send levels and pre/post settings on the same tracks', async ({
    page,
}) => {
    test.setTimeout(180_000);
    await setupWorkspace(page, { clearLocalStorage: false });
    await launch_new_project(page);
    await chooseProjectDirectory(page);
    for (let count = 1; count <= SOURCES.length; count += 1) {
        await addAudioTrack(page, count);
    }

    await showInspector(page);
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByRole('button', { name: 'Create Bus', exact: true }).click();
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(4);
    await expect(tracks.getByText('Bus 1', { exact: true })).toBeVisible();
    await showMixerSends(page);

    const sources = [];
    for (const source of SOURCES) {
        sources.push({ ...source, id: await channelId(page, source.name) });
    }
    const identities = [...sources, { name: 'Bus 1', id: await channelId(page, 'Bus 1') }];
    expect(new Set(identities.map(({ id }) => id)).size).toBe(4);

    for (const source of sources) {
        await selectSource(page, source.id);
        const channel = page.getByTestId(`channel-${source.id}`);
        const send = channel.getByRole('slider', { name: 'Send to Bus 1', exact: true });
        await expect(send).toHaveAttribute('aria-valuenow', '0');
        for (let position = 10; position <= source.position; position += 10) {
            await send.press('PageUp');
            await expect(inspector.getByRole('slider', { name: 'Send to Bus 1', exact: true })).toHaveAttribute(
                'aria-valuenow',
                String(position)
            );
        }
        if (source.tap === 'PRE') {
            await send.press('Shift+F10');
            await page.getByRole('menuitemcheckbox', { name: 'Pre-fader' }).click();
        }
        await expectSend(page, source.id, source.position, source.tap);
    }

    await expect(page.locator('[title="Unsaved changes"]')).toBeVisible();
    await page.getByTestId('project-name').click();
    await page.getByRole('menuitem', { name: /^Save/ }).click();
    await expect(page.locator('[title="Unsaved changes"]')).toHaveCount(0);
    const saved = await page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const chosen = await root.getDirectoryHandle('chosen-project-directory');
        const projects = await chosen.getDirectoryHandle('projects');
        const generations = [];
        for await (const [id, handle] of projects as AsyncIterable<
            [string, FileSystemDirectoryHandle | FileSystemFileHandle]
        >) {
            if (handle.kind !== 'directory') {
                throw new Error(`Unexpected project entry: ${id}`);
            }
            const manifestFile = await (await handle.getFileHandle('manifest.json')).getFile();
            const manifest: unknown = JSON.parse(await manifestFile.text());
            if (
                typeof manifest !== 'object' ||
                manifest === null ||
                !('format' in manifest) ||
                manifest.format !== 'sourdaw-project-directory-v1' ||
                !('projectId' in manifest) ||
                manifest.projectId !== id ||
                !('document' in manifest) ||
                typeof manifest.document !== 'object' ||
                manifest.document === null ||
                !('path' in manifest.document) ||
                typeof manifest.document.path !== 'string' ||
                !/^document\.[a-f0-9]{64}\.sdaw$/.test(manifest.document.path)
            ) {
                throw new Error(`Invalid saved project manifest: ${id}`);
            }
            const document = await (await handle.getFileHandle(manifest.document.path)).getFile();
            generations.push({ id, documentPath: manifest.document.path, header: await document.slice(0, 4).text() });
        }
        return generations;
    });
    expect(saved).toHaveLength(1);
    for (const generation of saved) {
        expect(generation.documentPath).toMatch(/^document\.[a-f0-9]{64}\.sdaw$/);
        expect(generation.header).toBe('SDAW');
    }

    const previousDocument = await page.evaluate(() => performance.timeOrigin);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 45_000 });
    expect(await page.evaluate(() => performance.timeOrigin)).toBeGreaterThan(previousDocument);
    await expect(tracks.getByRole('row')).toHaveCount(4);
    await showMixerSends(page);
    for (const identity of identities) {
        await expect(page.getByTestId(`channel-${identity.id}`)).toHaveAttribute(
            'aria-label',
            `${identity.name} channel`
        );
        await expect(tracks.locator(`[data-track-id="${identity.id}"]`)).toBeVisible();
    }
    for (const source of sources) {
        await expectSend(page, source.id, source.position, source.tap);
    }
    await expect(page.locator('[title="Unsaved changes"]')).toHaveCount(0);
});
