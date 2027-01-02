import { randomUUID } from 'node:crypto';
import { env } from 'node:process';

import { type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { readWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import {
    cleanupWavReplacementDirectory,
    inFlightDirectoryEntries,
    settledDirectoryEntries,
} from './helpers/wavReplacementCleanup';

type PickerOptions = { suggestedName: string; types: { accept: Record<string, string[]> }[] };
type Transaction = {
    writes: number;
    bytes: number;
    closeCalls: number;
    closes: number;
    abortCalls: number;
    aborts: number;
    held: boolean;
};
type Proof = { picks: PickerOptions[]; transactions: Transaction[] };

const DESTINATION = 'replacement.wav';
const PROOF_KEY = '__wavReplacementProof';
const RELEASE_OPEN_WRITABLES_KEY = '__wavReplacementReleaseOpenWritables';
const COMPLETION_TIMEOUT_MS = 120_000;

async function readDestination(page: Page, directory: string): Promise<Buffer> {
    const bytes = await page.evaluate(
        async ({ directory, name }) => {
            const root = await navigator.storage.getDirectory();
            const owned = await root.getDirectoryHandle(directory);
            const file = await (await owned.getFileHandle(name)).getFile();
            return Array.from(new Uint8Array(await file.arrayBuffer()));
        },
        { directory, name: DESTINATION }
    );
    return Buffer.from(bytes);
}

async function readProof(page: Page): Promise<Proof> {
    return page.evaluate((key) => Reflect.get(window, key) as Proof, PROOF_KEY);
}

async function readDirectoryEntries(page: Page, directory: string): Promise<string[]> {
    return page.evaluate(async (directory) => {
        const root = await navigator.storage.getDirectory();
        const owned = await root.getDirectoryHandle(directory);
        const names: string[] = [];
        for await (const name of owned.keys()) {
            names.push(name);
        }
        return names;
    }, directory);
}

async function expectOnlyDestination(page: Page, directory: string): Promise<void> {
    const names = await readDirectoryEntries(page, directory);
    expect(settledDirectoryEntries(names)).toEqual([DESTINATION]);
}

async function expectOnlyDestinationInFlight(page: Page, directory: string): Promise<void> {
    const names = await readDirectoryEntries(page, directory);
    expect(inFlightDirectoryEntries(names, DESTINATION)).toEqual([DESTINATION]);
}

function expectSignedWindows(bytes: Buffer, frames: number, levels: readonly [number, number][]): void {
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
    expect(bytes.readUInt32LE(4) + 8).toBe(bytes.length);
    expect(bytes.toString('ascii', 12, 16)).toBe('fmt ');
    expect(bytes.readUInt16LE(20)).toBe(1);
    expect(bytes.readUInt16LE(34)).toBe(24);
    const wav = readWav(bytes);
    expect(wav.sampleRate).toBe(48_000);
    expect(wav.length).toBe(frames);
    expect(wav.channels).toHaveLength(2);
    for (const [index, pair] of levels.entries()) {
        const center = Math.round(frames * (index === 0 ? 0.25 : 0.75));
        for (let frame = center - 64; frame < center + 64; frame++) {
            const left = wav.channels[0][frame];
            const right = wav.channels[1][frame];
            expect(left, `left signed window ${index}, frame ${frame}`).toBeCloseTo(pair[0], 5);
            expect(right, `right signed window ${index}, frame ${frame}`).toBeCloseTo(pair[1], 5);
        }
    }
}

async function configureDialog(page: Page, startBeat: number, endBeat: number): Promise<Locator> {
    await page.getByTestId('project-name').click();
    await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
    const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('export-format-wav')).toBeChecked();
    for (const format of ['mp3', 'flac', 'ogg', 'opus']) {
        await expect(dialog.getByTestId(`export-format-${format}`)).not.toBeChecked();
    }
    const loop = dialog.getByRole('radio', {
        name: `Loop region (beat ${startBeat.toFixed(2)} → ${endBeat.toFixed(2)})`,
        exact: true,
    });
    await loop.check();
    await expect(loop).toBeChecked();
    await expect(dialog.getByRole('radio', { name: 'Whole project', exact: true })).not.toBeChecked();
    await dialog.getByRole('radio', { name: 'Stereo', exact: true }).check();
    for (const name of ['48.0k', '24-bit', 'As mixed', 'Off']) {
        await dialog.getByRole('radio', { name, exact: true }).click();
    }
    await dialog.getByLabel('Auto-detect', { exact: true }).uncheck();
    await dialog.getByLabel('Tail seconds', { exact: true }).fill('0');
    await expect(dialog.getByLabel('Tail seconds', { exact: true })).toHaveValue('0');
    return dialog;
}

async function completeExport(dialog: Locator): Promise<void> {
    await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
    await expect(dialog.getByText('Export complete.', { exact: true })).toBeVisible({ timeout: COMPLETION_TIMEOUT_MS });
    await expect(dialog.getByText(/Export failed/)).toBeHidden();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
}

test('cancelled WAV replacement preserves the completed destination and a new loop retry replaces it', async ({
    page,
}) => {
    test.setTimeout(COMPLETION_TIMEOUT_MS * 3 + 60_000);
    const directory = `wav-replacement-${randomUUID()}`;
    await setupWorkspace(page);
    await launch_new_project(page);
    const entry = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
    let testPassed = false;
    try {
        await page.evaluate(
            async ({ directory, name, key, releaseKey }) => {
                const root = await navigator.storage.getDirectory();
                const owned = await root.getDirectoryHandle(directory, { create: true });
                const handle = await owned.getFileHandle(name, { create: true });
                const proof: Proof = { picks: [], transactions: [] };
                const activeWritables = new Set<{ writable: FileSystemWritableFileStream; release?: () => void }>();
                Reflect.set(window, key, proof);
                Reflect.set(window, releaseKey, async () => {
                    const entries = [...activeWritables];
                    activeWritables.clear();
                    for (const entry of entries) {
                        try {
                            await entry.writable.abort();
                        } catch (error) {
                            console.warn('WAV replacement cleanup failed to abort held writable:', error);
                        } finally {
                            entry.release?.();
                        }
                    }
                });
                Object.defineProperty(window, 'showSaveFilePicker', {
                    configurable: true,
                    value: async (options: PickerOptions) => {
                        proof.picks.push(options);
                        return {
                            createWritable: async () => {
                                const writable = await handle.createWritable();
                                const active: { writable: FileSystemWritableFileStream; release?: () => void } = {
                                    writable,
                                };
                                activeWritables.add(active);
                                const transaction: Transaction = {
                                    writes: 0,
                                    bytes: 0,
                                    closeCalls: 0,
                                    closes: 0,
                                    abortCalls: 0,
                                    aborts: 0,
                                    held: false,
                                };
                                proof.transactions.push(transaction);
                                const hold = proof.transactions.length === 2;
                                return {
                                    write: async (bytes: Uint8Array<ArrayBuffer>) => {
                                        await writable.write(bytes);
                                        transaction.writes += 1;
                                        transaction.bytes += bytes.byteLength;
                                        if (hold && bytes.byteLength > 0 && transaction.writes === 1) {
                                            await new Promise<void>((resolve) => {
                                                active.release = resolve;
                                                transaction.held = true;
                                            });
                                            transaction.held = false;
                                        }
                                    },
                                    close: async () => {
                                        transaction.closeCalls += 1;
                                        await writable.close();
                                        activeWritables.delete(active);
                                        transaction.closes += 1;
                                    },
                                    abort: async () => {
                                        transaction.abortCalls += 1;
                                        await writable.abort();
                                        activeWritables.delete(active);
                                        transaction.aborts += 1;
                                        active.release?.();
                                    },
                                };
                            },
                        };
                    },
                });
            },
            { directory, name: DESTINATION, key: PROOF_KEY, releaseKey: RELEASE_OPEN_WRITABLES_KEY }
        );

        const fixture = await page.evaluate(async (url) => {
            const { command, audio, arrangement, crdt, transport }: typeof import('./persistedHydrationEntry') =
                await import(url);
            const trackId = crypto.randomUUID();
            await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
            await command.executeAppAction({ type: 'setMasterGain', payload: { gain: 1 } });
            const masterTrack = arrangement.trackStore.value?.tracks.find((candidate) => candidate.kind === 'master');
            if (!masterTrack) {
                throw new Error('Replacement fixture master track was not created');
            }
            await command.executeAppAction({
                type: 'setTrackGain',
                payload: { trackId: masterTrack.id, gain: 1, expectedGain: masterTrack.gain },
            });
            await command.executeAppAction({
                type: 'addTrack',
                payload: { id: trackId, name: 'Replacement windows', kind: 'audio' },
            });
            const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
            if (!track) {
                throw new Error('Replacement fixture track was not created');
            }
            await command.executeAppAction({
                type: 'setTrackGain',
                payload: { trackId, gain: 1, expectedGain: track.gain },
            });
            const ranges = [
                {
                    startBeat: 0,
                    endBeat: 1,
                    levels: [
                        [0.08, -0.04],
                        [-0.04, 0.08],
                    ],
                },
                {
                    startBeat: 1,
                    endBeat: 3,
                    levels: [
                        [0.14, 0.07],
                        [-0.07, -0.14],
                    ],
                },
                {
                    startBeat: 3,
                    endBeat: 6,
                    levels: [
                        [-0.06, 0.12],
                        [0.1, -0.05],
                    ],
                },
            ] as const;
            for (const [index, range] of ranges.entries()) {
                const buffer = new AudioBuffer({
                    numberOfChannels: 2,
                    length: (range.endBeat - range.startBeat) * 24_000,
                    sampleRate: 48_000,
                });
                for (const channel of [0, 1] as const) {
                    buffer.getChannelData(channel).fill(range.levels[0][channel], 0, buffer.length / 2);
                    buffer.getChannelData(channel).fill(range.levels[1][channel], buffer.length / 2);
                }
                const audioBufferId = audio.cacheAudioBuffer({ buffer });
                await command.executeAppAction({
                    type: 'addClip',
                    payload: {
                        trackId,
                        name: `Signed range ${index + 1}`,
                        startBeat: range.startBeat,
                        endBeat: range.endBeat,
                        type: 'audio',
                        audioBufferId,
                    },
                });
            }
            await command.executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 0, endBeat: 1 } });
            crdt.settlePendingProjectWritesAndCaptureRevision();
            const committedTrack = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
            const committedMasterTrack = arrangement.trackStore.value?.tracks.find(
                (candidate) => candidate.id === masterTrack.id
            );
            return {
                bpm: transport.transportStore.value?.tempo,
                masterGain: transport.transportStore.value?.masterGain,
                masterTrackGain: committedMasterTrack?.gain,
                trackGain: committedTrack?.gain,
            };
        }, entry);
        expect(fixture.bpm).toBe(120);
        expect(fixture.masterGain).toBe(100);
        expect(fixture.masterTrackGain).toBe(1);
        expect(fixture.trackGain).toBe(1);

        let dialog = await configureDialog(page, 0, 1);
        await completeExport(dialog);
        const original = await readDestination(page, directory);
        expectSignedWindows(original, 24_000, [
            [0.08, -0.04],
            [-0.04, 0.08],
        ]);
        await expectOnlyDestination(page, directory);

        async function setLoop(startBeat: number, endBeat: number): Promise<void> {
            await page.evaluate(
                async ({ url, startBeat, endBeat }) => {
                    const { command, crdt }: typeof import('./persistedHydrationEntry') = await import(url);
                    await command.executeAppAction({ type: 'setLoopRegion', payload: { startBeat, endBeat } });
                    crdt.settlePendingProjectWritesAndCaptureRevision();
                },
                { url: entry, startBeat, endBeat }
            );
        }

        await setLoop(1, 3);
        dialog = await configureDialog(page, 1, 3);
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
        await expect.poll(async () => (await readProof(page)).transactions[1]?.held).toBe(true);
        expect((await readProof(page)).transactions[1]).toMatchObject({ writes: 1, closes: 0, aborts: 0, held: true });
        expect((await readProof(page)).transactions[1].bytes).toBeGreaterThan(0);
        expect(await readDestination(page, directory)).toEqual(original);
        await expectOnlyDestinationInFlight(page, directory);
        await dialog.getByRole('button', { name: 'Cancel export', exact: true }).click();
        await expect.poll(async () => (await readProof(page)).transactions[1].aborts).toBe(1);
        await expect(dialog.getByText('Export cancelled.', { exact: true })).toBeVisible();
        await expect(dialog.getByRole('button', { name: 'Export mixdown', exact: true })).toBeEnabled();
        await expect(dialog.getByRole('group', { name: 'Export summary' })).toBeVisible();
        expect((await readProof(page)).transactions[1]).toMatchObject({ writes: 1, closes: 0, aborts: 1, held: false });
        expect(await readDestination(page, directory)).toEqual(original);
        await expectOnlyDestination(page, directory);
        await dialog.getByTestId('export-cancel').click();
        await expect(dialog).toBeHidden();

        await setLoop(3, 6);
        dialog = await configureDialog(page, 3, 6);
        await completeExport(dialog);
        const replacement = await readDestination(page, directory);
        expect(replacement).not.toEqual(original);
        expectSignedWindows(replacement, 72_000, [
            [-0.06, 0.12],
            [0.1, -0.05],
        ]);
        await expectOnlyDestination(page, directory);
        const proof = await readProof(page);
        expect(proof.picks).toHaveLength(3);
        expect(proof.transactions).toHaveLength(3);
        for (const pick of proof.picks) {
            expect(pick.suggestedName).toMatch(/^Sourdaw_Mixdown_\d+\.wav$/);
            expect(pick.types).toEqual([{ accept: { 'audio/wav': ['.wav'] } }]);
        }
        const terminalCounts = proof.transactions.map(({ closeCalls, closes, abortCalls, aborts, held }) => ({
            closeCalls,
            closes,
            abortCalls,
            aborts,
            held,
        }));
        expect(terminalCounts).toEqual([
            { closeCalls: 1, closes: 1, abortCalls: 0, aborts: 0, held: false },
            { closeCalls: 0, closes: 0, abortCalls: 1, aborts: 1, held: false },
            { closeCalls: 1, closes: 1, abortCalls: 0, aborts: 0, held: false },
        ]);
        for (const transaction of proof.transactions) {
            expect(transaction.writes).toBeGreaterThan(0);
            expect(transaction.bytes).toBeGreaterThan(0);
        }
        testPassed = true;
    } finally {
        if (!page.isClosed()) {
            await cleanupWavReplacementDirectory({
                testPassed,
                releaseOpenWritables: async () => {
                    await page.evaluate(async (releaseKey) => {
                        const release = Reflect.get(window, releaseKey) as (() => Promise<void>) | undefined;
                        if (typeof release === 'function') {
                            await release();
                        }
                    }, RELEASE_OPEN_WRITABLES_KEY);
                },
                removeDirectory: async () => {
                    await page.evaluate(async (directory) => {
                        const root = await navigator.storage.getDirectory();
                        try {
                            await root.removeEntry(directory, { recursive: true });
                        } catch (error) {
                            if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
                                throw error;
                            }
                        }
                    }, directory);
                },
            });
        }
    }
});
