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

async function addAudioTrack(page: Page, count: number): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    const palette = page.getByTestId('command-palette-input');
    await palette.fill('Add Audio Track');
    await page.getByRole('option', { name: 'Add Audio Track', exact: true }).click();
    await expect(page.getByRole('grid', { name: /Track list/i }).first().getByRole('row')).toHaveCount(count);
}

async function showMixerSends(page: Page): Promise<void> {
    const dock = page.getByRole('button', { name: 'Toggle bottom dock', exact: true });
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

async function selectSource(page: Page, id: string): Promise<void> {
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await tracks.locator(`[data-track-id="${id}"]`).click();
    const toggle = page.getByRole('button', { name: 'Toggle inspector', exact: true });
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') {
        await toggle.click();
    }
    await expect(page.getByRole('complementary', { name: 'Inspector panel' })).toBeVisible();
}

async function expectSend(page: Page, id: string, position: number, tap: 'PRE' | 'POST'): Promise<void> {
    const channel = page.getByTestId(`channel-${id}`);
    await expect(channel.getByRole('slider', { name: 'Send to Bus 1', exact: true })).toHaveAttribute(
        'aria-valuenow',
        String(position)
    );
    await expect(channel.getByRole('button', { name: /Toggle send to Bus 1 .*-fader/ })).toHaveText(tap);

    await selectSource(page, id);
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await expect(inspector.getByRole('slider', { name: 'Send to Bus 1', exact: true })).toHaveAttribute(
        'aria-valuenow',
        String(position)
    );
    await expect(inspector.getByRole('button', { name: /Toggle send to Bus 1 .*-fader/ })).toHaveText(tap);
}

test('startup reload restores distinct saved send levels and pre/post settings on the same tracks', async ({ page }) => {
    test.setTimeout(180_000);
    await setupWorkspace(page, { clearLocalStorage: false });
    await launch_new_project(page);
    await chooseProjectDirectory(page);
    for (let count = 1; count <= SOURCES.length; count += 1) {
        await addAudioTrack(page, count);
    }

    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByRole('button', { name: 'Create Bus', exact: true }).click();
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(4);
    await expect(tracks.getByText('Bus 1', { exact: true })).toBeVisible();
    await showMixerSends(page);

    const mixer = page.getByRole('region', { name: 'Mixer panel' });
    const identities = [];
    for (const name of [...SOURCES.map((source) => source.name), 'Bus 1']) {
        const channel = mixer.getByRole('row', { name: `${name} channel`, exact: true });
        const testId = await channel.getAttribute('data-testid');
        expect(testId).toMatch(/^channel-.+/);
        if (testId === null) {
            throw new Error(`Missing channel identity for ${name}`);
        }
        identities.push({ name, id: testId.slice('channel-'.length) });
    }
    expect(new Set(identities.map(({ id }) => id)).size).toBe(4);

    for (const source of SOURCES) {
        const identity = identities.find(({ name }) => name === source.name);
        if (identity === undefined) {
            throw new Error(`Missing source identity for ${source.name}`);
        }
        await selectSource(page, identity.id);
        const channel = page.getByTestId(`channel-${identity.id}`);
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
            await channel.getByRole('button', { name: 'Toggle send to Bus 1 pre-fader', exact: true }).click();
        }
        await expectSend(page, identity.id, source.position, source.tap);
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
            const manifest = await (await handle.getFileHandle('manifest.json')).getFile();
            const headers = [];
            for await (const [name, child] of handle as AsyncIterable<
                [string, FileSystemDirectoryHandle | FileSystemFileHandle]
            >) {
                if (name.endsWith('.sdaw') && 'getFile' in child) {
                    headers.push(await (await child.getFile()).slice(0, 4).text());
                }
            }
            generations.push({ id, manifest: await manifest.text(), headers });
        }
        return generations;
    });
    expect(saved).toHaveLength(1);
    for (const generation of saved) {
        expect(JSON.parse(generation.manifest)).toMatchObject({
            format: 'sourdaw-project-directory-v1',
            projectId: generation.id,
            document: { path: expect.stringMatching(/^document\..+\.sdaw$/) },
        });
        expect(generation.headers).toContain('SDAW');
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
    for (const source of SOURCES) {
        const identity = identities.find(({ name }) => name === source.name);
        if (identity === undefined) {
            throw new Error(`Missing restored source identity for ${source.name}`);
        }
        await expectSend(page, identity.id, source.position, source.tap);
    }
    await expect(page.locator('[title="Unsaved changes"]')).toHaveCount(0);
});
