import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { chromium, devices, type Page } from '@playwright/test';

import { buildSineWav } from './audioClipFixture';
import { expect, test } from './e2eTest';
import { select_dock_tab, setupWorkspace, wait_for_launch_first_paint, wait_for_workspace_ready } from './e2eUtils';
import {
    LOOP_TRACK_NAME,
    openLoopStationWithStereoInput,
    waitForLoopStationInputFrames,
} from './loopStationAudioFixture';
import {
    countFolderLoopStarts,
    observeFolderLoopMonitor,
    observeFolderLoopStarts,
    readFolderLoopReplay,
} from './loopStationFolderReplay';
import { grantProjectFolder } from './projectFolderAccess';

const PROJECT_NAME = 'Stopped stereo loops';
const CONTROL_NAME = 'Arrangement control.wav';

type Manifest = {
    format: string;
    projectId: string;
    pcm: {
        bufferId: string;
        sampleRate: number;
        channels: { path: string; sha256: string }[];
    }[];
};

async function readProject(page: Page, trackId: string) {
    return page.evaluate(
        async ({ trackId, controlName }) => {
            const { getAllTracks }: typeof import('../../src/modules/Arrangement/useCases') =
                await import('/src/modules/Arrangement/useCases/index.ts');
            const { getCachedAudioBuffer }: typeof import('../../src/modules/AudioEngine/useCases') =
                await import('/src/modules/AudioEngine/useCases/index.ts');
            const { projectStore }: typeof import('../../src/modules/Project/stores') =
                await import('/src/modules/Project/stores/index.ts');
            const { loopStationStore }: typeof import('../../src/modules/SessionLauncher/stores') =
                await import('/src/modules/SessionLauncher/stores/index.ts');

            async function describePcm(bufferId: string | undefined) {
                const buffer = bufferId && getCachedAudioBuffer({ bufferId });
                if (!buffer) {
                    return null;
                }
                const channels = await Promise.all(
                    Array.from({ length: buffer.numberOfChannels }, async (_, channel) => {
                        const pcm = buffer.getChannelData(channel);
                        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', pcm));
                        return {
                            sha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''),
                            peak: pcm.reduce((largest, sample) => Math.max(largest, Math.abs(sample)), 0),
                        };
                    })
                );
                return { frames: buffer.length, sampleRate: buffer.sampleRate, channels };
            }

            const projectId = projectStore.value?.projectId;
            if (!projectId) {
                throw new Error('The workspace has no project ID');
            }
            const clip = getAllTracks()
                .find((track) => track.id === trackId)
                ?.clips.find((clip) => clip.name === controlName || clip.name === controlName.replace(/\.wav$/, ''));
            const control = clip && {
                id: clip.id,
                trackId,
                bufferId: clip.audioBufferId,
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                pcm: await describePcm(clip.audioBufferId),
            };
            const trackSlots = (loopStationStore.value?.slots ?? []).filter((slot) => slot.trackId === trackId);
            const slotsByRow = trackSlots.sort((a, b) => a.row - b.row);
            const slots = await Promise.all(
                slotsByRow.map(async (slot) => ({
                    id: slot.id,
                    trackId: slot.trackId,
                    row: slot.row,
                    column: slot.column,
                    state: slot.state,
                    lengthBeats: slot.lengthBeats,
                    bufferId: slot.audioBufferId,
                    layers: slot.layers,
                    volume: slot.volume,
                    quantize: slot.quantize,
                    pcm: await describePcm(slot.audioBufferId),
                }))
            );
            return { projectId, control: control ?? null, slots };
        },
        { trackId, controlName: CONTROL_NAME }
    );
}

async function readDocumentLoops(page: Page, trackId: string) {
    return page.evaluate(async (id) => {
        const { DOC_PREFIX_ROOT, getCrdtDoc }: typeof import('../../src/modules/CrdtDocument/useCases') =
            await import('/src/modules/CrdtDocument/useCases/index.ts');
        const root = getCrdtDoc<{ loopStation?: { slots: { id: string; trackId: string; audioBufferId: string }[] } }>(
            DOC_PREFIX_ROOT
        );
        const trackSlots = (root?.loopStation?.slots ?? []).filter((slot) => slot.trackId === id);
        const bindings = trackSlots.map((slot) => ({
            id: slot.id,
            bufferId: slot.audioBufferId,
        }));
        return bindings.sort((a, b) => a.id.localeCompare(b.id));
    }, trackId);
}

async function importArrangementControl(page: Page, trackId: string) {
    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    await trackList.locator(`[role="row"][data-track-id="${trackId}"]`).click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    await (await chooser).setFiles({ name: CONTROL_NAME, mimeType: 'audio/wav', buffer: buildSineWav(0.5) });
}

async function recordStoppedSlot(page: Page, row: number, inputFrames: number) {
    const region = page.getByRole('region', { name: 'Loop station' });
    await region
        .getByRole('button', { name: `New slot, row ${row} on ${LOOP_TRACK_NAME}`, exact: true })
        .first()
        .click();
    await region
        .getByRole('button', { name: `Record or overdub slot ${row} on ${LOOP_TRACK_NAME}`, exact: true })
        .click();
    await expect(region.getByText('Recording', { exact: true })).toBeVisible();
    await waitForLoopStationInputFrames(page, inputFrames);
    await region.getByRole('button', { name: `Finish slot ${row} on ${LOOP_TRACK_NAME}`, exact: true }).click();
    await expect(region.getByText('Playing', { exact: true })).toBeVisible();
    await region.getByRole('button', { name: `Stop slot ${row} on ${LOOP_TRACK_NAME}`, exact: true }).click();
    await expect(region.getByText('Stopped', { exact: true })).toHaveCount(row);
}

async function removeLocalProjectData(page: Page): Promise<void> {
    // Only the Open Recent index and the browser's external folder binding survive.
    // The neutral document loads no application code or project PCM.
    await page.goto('/src/modules/CrdtDocument/models/CrdtRootLineage.ts');
    const databases = ['sourdaw-crdt-docs', 'sourdaw-projects', 'sourdaw-audio'];
    const remaining = await page.evaluate(async (databases) => {
        for (const name of databases) {
            await new Promise<void>((resolve, reject) => {
                const request = indexedDB.deleteDatabase(name);
                request.onsuccess = () => resolve();
                request.onerror = () => reject(new Error(`Could not remove ${name}`, { cause: request.error }));
                request.onblocked = () => reject(new Error(`Database ${name} remains open`));
            });
        }
        const noLastBinding = await new Promise<boolean>((resolve, reject) => {
            const open = indexedDB.open('sourdaw-project-directory-bindings');
            open.onerror = () => reject(new Error('Could not open the saved folder bindings', { cause: open.error }));
            open.onsuccess = () => {
                const database = open.result;
                const transaction = database.transaction('directories', 'readwrite');
                const directories = transaction.objectStore('directories');
                // Remove automatic resume, leaving the real serialized grant for Open Recent.
                directories.delete('last');
                const last = directories.get('last');
                transaction.oncomplete = () => {
                    database.close();
                    resolve(last.result === undefined);
                };
                transaction.onerror = () => {
                    database.close();
                    reject(new Error('Could not remove the automatic resume binding', { cause: transaction.error }));
                };
            };
        });
        return { databases: (await indexedDB.databases()).map(({ name }) => name), noLastBinding };
    }, databases);
    expect(remaining.noLastBinding).toBe(true);
    expect(remaining.databases).toContain('sourdaw-project-directory-bindings');
    for (const name of databases) {
        expect(remaining.databases).not.toContain(name);
    }
}

test('saves, cold-reopens and replays two stopped stereo loops from the project folder', async ({
    baseURL,
}, testInfo) => {
    test.setTimeout(120_000);
    if (!baseURL) {
        throw new Error('Missing application origin');
    }
    const folder = testInfo.outputPath('external-project-root');
    await mkdir(folder, { recursive: true });
    const profile = testInfo.outputPath('external-browser-profile');
    const options = {
        ...devices['Desktop Chrome'],
        baseURL,
        headless: true,
        serviceWorkers: 'block' as const,
        permissions: ['microphone'],
        args: ['--enable-experimental-web-platform-features'],
    };
    const capture = await chromium.launchPersistentContext(profile, options);
    const { before, manifest, committed, trackId } = await (async () => {
        try {
            return await test.step('capture and save two stopped stereo loops to the project folder', async () => {
                const page = capture.pages()[0] ?? (await capture.newPage());
                const trackId = await openLoopStationWithStereoInput(page);
                await page.getByRole('button', { name: 'Project menu: Untitled Project', exact: true }).click();
                await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
                await page.locator('input:focus').fill(PROJECT_NAME);
                await page.locator('input:focus').press('Enter');
                await expect(page.getByTestId('project-name')).toHaveText(PROJECT_NAME);

                await recordStoppedSlot(page, 1, 12_288);
                await recordStoppedSlot(page, 2, 30_720);
                await importArrangementControl(page, trackId);
                await expect.poll(async () => (await readProject(page, trackId)).control?.pcm).toBeTruthy();

                const before = await readProject(page, trackId);
                expect(before.slots).toHaveLength(2);
                expect(
                    before.slots.map(({ row, column, state, layers }) => [row, column, state, layers.length])
                ).toEqual([
                    [0, 0, 'stopped', 1],
                    [1, 1, 'stopped', 1],
                ]);
                expect(new Set(before.slots.map(({ bufferId }) => bufferId)).size).toBe(2);
                const digests = before.slots.flatMap(({ pcm }) => {
                    expect(pcm?.sampleRate).toBe(48_000);
                    expect(pcm?.frames).toBeGreaterThan(8_192);
                    expect(pcm?.channels).toHaveLength(2);
                    for (const channel of pcm?.channels ?? []) {
                        expect(channel.peak).toBeGreaterThan(0.05);
                    }
                    return pcm?.channels.map((channel) => channel.sha256) ?? [];
                });
                expect(new Set(digests).size).toBe(4);

                await grantProjectFolder(page, folder);
                await page.getByRole('button', { name: `Project menu: ${PROJECT_NAME}`, exact: true }).click();
                await page.getByRole('menuitem', { name: /^Save(?: |$)/ }).click();
                const committed = join(folder, 'projects', before.projectId);
                const manifestPath = join(committed, 'manifest.json');
                await expect
                    .poll(() => readFile(manifestPath, 'utf8').catch(() => ''), { timeout: 30_000 })
                    .toContain(before.projectId);
                await expect(page.getByTitle('Unsaved changes')).toHaveCount(0);
                const manifest: Manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
                expect(manifest.format).toBe('sourdaw-project-directory-v1');
                expect(manifest.projectId).toBe(before.projectId);
                expect(manifest.pcm.map(({ bufferId }) => bufferId)).toContain(before.control?.bufferId);
                await testInfo.attach('stopped-loops-before-reopen', {
                    body: JSON.stringify({ before, diskPcm: manifest.pcm }, null, 2),
                    contentType: 'application/json',
                });
                await page.close();
                await removeLocalProjectData(await capture.newPage());
                return { before, manifest, committed, trackId };
            });
        } finally {
            await capture.close();
        }
    })();

    const reopen = await chromium.launchPersistentContext(profile, options);
    try {
        const page = reopen.pages()[0] ?? (await reopen.newPage());
        const census = await test.step('cold-reopen the saved project folder and verify restored state', async () => {
            await setupWorkspace(page, { clearLocalStorage: false });
            await wait_for_launch_first_paint(page);
            await observeFolderLoopStarts(page);
            await page.getByRole('button', { name: `Open recent project ${PROJECT_NAME}`, exact: true }).click();
            await wait_for_workspace_ready(page);
            await expect(page.getByTestId('project-name')).toHaveText(PROJECT_NAME);
            const after = await readProject(page, trackId);
            await testInfo.attach('stopped-loop-folder-reopen', {
                body: JSON.stringify({ before, after, diskPcm: manifest.pcm }, null, 2),
                contentType: 'application/json',
            });
            expect(after.projectId).toBe(before.projectId);
            expect(after.control).toEqual(before.control);
            expect(after.slots, 'Open Recent must restore both committed stopped slots').toEqual(before.slots);
            expect(await countFolderLoopStarts(page), 'cold open must not launch a loop voice').toBe(0);
            const census = await page.evaluate(async () => {
                const { collectDurableOwnedAudioBufferIds }: typeof import('../../src/modules/Project/useCases') =
                    await import('/src/modules/Project/useCases/index.ts');
                const live = await collectDurableOwnedAudioBufferIds();
                return { ids: live.ids, current: live.isCurrent() };
            });
            expect(census.current).toBe(true);
            expect(census.ids).toEqual(expect.arrayContaining(before.slots.map((slot) => slot.bufferId)));
            return census;
        });

        await test.step('replay both stopped stereo loops and verify stereo monitor PCM', async () => {
            const dock = page.getByTestId('toggle-bottom-dock');
            if ((await dock.getAttribute('aria-pressed')) === 'false') {
                await dock.click();
            }
            await select_dock_tab(page, 'Loop Station');
            const region = page.getByRole('region', { name: 'Loop station' });
            await expect(region.getByText('Stopped', { exact: true })).toHaveCount(2);
            await expect(region.getByRole('button', { name: 'Arm keys' })).toBeVisible();
            await observeFolderLoopMonitor(page);
            const replayed = [];
            for (const [index, slot] of before.slots.entries()) {
                if (!slot.bufferId || !slot.pcm) {
                    throw new Error(`Missing live PCM for slot ${slot.id}`);
                }
                await region
                    .getByRole('button', { name: `Play slot ${slot.row + 1} on ${LOOP_TRACK_NAME}`, exact: true })
                    .click();
                await expect(region.getByText('Playing', { exact: true })).toHaveCount(1);
                const replay = await readFolderLoopReplay(page, index, slot.bufferId);
                replayed.push({ slotId: slot.id, bufferId: slot.bufferId, ...replay });
                expect(replay).toMatchObject({
                    frames: slot.pcm.frames,
                    sampleRate: slot.pcm.sampleRate,
                    numberOfChannels: 2,
                    matchesCachedOwner: true,
                    offset: 0,
                });
                for (const pass of replay.passes) {
                    expect(pass).toHaveLength(2);
                    for (const channel of pass) {
                        expect(channel.frames).toBe(slot.pcm.frames);
                        expect(channel.peak).toBeGreaterThan(0.05);
                        expect(channel.gain).toBeGreaterThan(0.1);
                        expect(channel.relativeError).toBeLessThan(1e-6);
                    }
                }
                await region
                    .getByRole('button', { name: `Stop slot ${slot.row + 1} on ${LOOP_TRACK_NAME}`, exact: true })
                    .click();
                await expect(region.getByText('Stopped', { exact: true })).toHaveCount(2);
            }
            expect(await countFolderLoopStarts(page)).toBe(2);
            await testInfo.attach('stopped-loop-monitor-replay', {
                body: JSON.stringify({ replayed, census }, null, 2),
                contentType: 'application/json',
            });
        });

        await test.step('verify loop clear, empty pad, track delete undo, and saved disk PCM', async () => {
            const region = page.getByRole('region', { name: 'Loop station' });
            const expectedBindings = before.slots
                .map(({ id, bufferId }) => ({ id, bufferId }))
                .sort((a, b) => a.id.localeCompare(b.id));
            const undo = page.getByTestId('transport-undo');
            await region
                .getByRole('button', { name: `More actions for slot 1 on ${LOOP_TRACK_NAME}`, exact: true })
                .click();
            await page.getByRole('button', { name: `Clear loop, slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
            await expect(
                region.getByRole('button', { name: `Play slot 1 on ${LOOP_TRACK_NAME}`, exact: true })
            ).toBeDisabled();
            await expect
                .poll(() => readDocumentLoops(page, trackId))
                .toEqual(expectedBindings.filter((binding) => binding.id !== before.slots[0]?.id));
            await undo.click();
            await expect(
                region.getByRole('button', { name: `Play slot 1 on ${LOOP_TRACK_NAME}`, exact: true })
            ).toBeEnabled();
            await expect.poll(() => readDocumentLoops(page, trackId)).toEqual(expectedBindings);

            await region
                .getByRole('button', { name: `New slot, row 3 on ${LOOP_TRACK_NAME}`, exact: true })
                .first()
                .click();
            await expect(
                region.getByRole('button', { name: `Play slot 3 on ${LOOP_TRACK_NAME}`, exact: true })
            ).toBeDisabled();
            const emptyPad = (await readProject(page, trackId)).slots.find(({ row }) => row === 2);
            expect(emptyPad).toMatchObject({ state: 'empty', trackId, layers: [], pcm: null });
            expect(await readDocumentLoops(page, trackId)).toEqual(expectedBindings);

            const arrangementTrack = page
                .getByRole('grid', { name: /Track list/i })
                .first()
                .locator(`[role="row"][data-track-id="${trackId}"]`);
            await arrangementTrack.click({ button: 'right' });
            await page.getByRole('menuitem', { name: 'Delete Track', exact: true }).click();
            await page
                .getByRole('dialog', { name: /Delete/i })
                .getByRole('button', { name: 'Delete track', exact: true })
                .click();
            await expect(arrangementTrack).toHaveCount(0);
            await expect.poll(() => readDocumentLoops(page, trackId)).toEqual([]);
            await undo.click();
            await expect(arrangementTrack).toHaveCount(1);
            await expect.poll(() => readDocumentLoops(page, trackId)).toEqual(expectedBindings);
            await expect(
                region.getByRole('button', { name: `Play slot 3 on ${LOOP_TRACK_NAME}`, exact: true })
            ).toBeDisabled();
            await expect
                .poll(async () => (await readProject(page, trackId)).slots)
                .toEqual([...before.slots, emptyPad]);

            for (const slot of before.slots) {
                const saved = manifest.pcm.find(({ bufferId }) => bufferId === slot.bufferId);
                if (!saved || !slot.pcm) {
                    throw new Error(`The saved folder is missing PCM for slot ${slot.id}`);
                }
                expect(saved.sampleRate).toBe(slot.pcm.sampleRate);
                expect(saved.channels).toHaveLength(2);
                for (const [index, channel] of saved.channels.entries()) {
                    const bytes = await readFile(join(committed, channel.path));
                    const sha256 = createHash('sha256').update(bytes).digest('hex');
                    expect(bytes.length).toBe(slot.pcm.frames * 4);
                    expect(sha256).toBe(slot.pcm.channels[index]?.sha256);
                    expect(channel.sha256).toBe(`sha256:${sha256}`);
                }
            }
        });
    } finally {
        await reopen.close();
    }
});
