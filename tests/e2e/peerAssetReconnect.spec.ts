import { createHash } from 'node:crypto';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project_via_ui, setupWorkspace } from './e2eUtils';

const NAME = 'reconnect-pcm';
const FRAMES = 131_072;
const RATE = 48_000;
const CHUNK_BYTES = 256 * 1024;
const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
type Entry = typeof import('./persistedHydrationEntry');
type Track = NonNullable<Entry['arrangement']['trackStore']['value']>['tracks'][number];
type WireProbe = {
    blocked: number;
    firstToken: string | null;
    requests: { hash: string; attemptToken: string; missingChunks: number[] }[];
};
declare global {
    var reconnectProbe: WireProbe | undefined;
}

function fixtureWav(): Buffer {
    const wav = Buffer.alloc(44 + FRAMES * 2);
    wav.write('RIFF');
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(RATE, 24);
    wav.writeUInt32LE(RATE * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(FRAMES * 2, 40);
    for (let frame = 0; frame < FRAMES; frame++) {
        wav.writeInt16LE(((frame * 7919) % 32749) - 16374, 44 + frame * 2);
    }
    return wav;
}

const WAV = fixtureWav();
const DIGEST = createHash('sha256').update(WAV).digest('hex');
const HASH = `sha256:${DIGEST}`;

async function installWireProbe(page: Page, gate: boolean) {
    await page.addInitScript(
        ({ gate, hash }) => {
            const probe: WireProbe = { blocked: 0, firstToken: null, requests: [] };
            window.reconnectProbe = probe;
            const NativeConnection = window.RTCPeerConnection;
            window.RTCPeerConnection = class extends NativeConnection {
                constructor(configuration?: RTCConfiguration) {
                    super({ ...configuration, iceServers: [] });
                }
            };
            const nativeSend = RTCDataChannel.prototype.send;
            RTCDataChannel.prototype.send = function (data) {
                if (typeof data === 'string' && data.startsWith('{')) {
                    const envelope: unknown = JSON.parse(data);
                    if (
                        typeof envelope === 'object' &&
                        envelope !== null &&
                        'docId' in envelope &&
                        envelope.docId === '__asset__' &&
                        'data' in envelope &&
                        typeof envelope.data === 'string'
                    ) {
                        const message: unknown = JSON.parse(envelope.data);
                        if (
                            typeof message === 'object' &&
                            message !== null &&
                            'hash' in message &&
                            message.hash === hash &&
                            'attemptToken' in message &&
                            typeof message.attemptToken === 'string' &&
                            'type' in message
                        ) {
                            if (
                                message.type === 'asset.request' &&
                                'missingChunks' in message &&
                                Array.isArray(message.missingChunks) &&
                                message.missingChunks.every(Number.isInteger)
                            ) {
                                probe.requests.push({
                                    hash,
                                    attemptToken: message.attemptToken,
                                    missingChunks: message.missingChunks,
                                });
                            }
                            if (gate && message.type === 'asset.chunk' && 'index' in message && message.index === 1) {
                                probe.firstToken ??= message.attemptToken;
                                if (message.attemptToken === probe.firstToken) {
                                    probe.blocked++;
                                    return;
                                }
                            }
                        }
                    }
                }
                Reflect.apply(nativeSend, this, [data]);
            };
        },
        { gate, hash: HASH }
    );
}

async function state(page: Page, digest = false) {
    return page.evaluate(
        async ({ entry, hash, name, expected, digest }) => {
            const { arrangement, audio, collaboration, collaborationStores, crdt, project }: Entry = await import(
                entry
            );
            const doc = crdt.getCrdtDoc<{ tracks?: { tracks: Track[] }; projectMeta?: { projectId: string } }>('root');
            const clips = (tracks: Track[]) => tracks.flatMap((track) => track.clips);
            const raw = clips(doc?.tracks?.tracks ?? []);
            const projected = clips(arrangement.trackStore.value?.tracks ?? []);
            const clip = projected.find((item) => item.name === name);
            let buffer: ReturnType<typeof audio.getCachedAudioBuffer> | undefined;
            if (clip?.audioBufferId) {
                buffer = audio.getCachedAudioBuffer({ bufferId: clip.audioBufferId });
            }
            const blob = collaboration.getAssetTransfer()?.getAsset(hash);
            let wavDigest: string | null = null;
            let maxError: number | null = null;
            if (digest && blob) {
                wavDigest = Array.from(
                    new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())),
                    (byte) => byte.toString(16).padStart(2, '0')
                ).join('');
            }
            if (digest && buffer) {
                const bytes = Uint8Array.from(atob(expected), (character) => character.charCodeAt(0));
                const view = new DataView(bytes.buffer);
                maxError = 0;
                for (let frame = 0; frame < buffer.length; frame++) {
                    maxError = Math.max(
                        maxError,
                        Math.abs(buffer.getChannelData(0)[frame] - view.getInt16(44 + frame * 2, true) / 32768)
                    );
                }
            }
            let pcm: { frames: number; rate: number; channels: number; maxError: number | null } | null = null;
            if (buffer) {
                pcm = {
                    frames: buffer.length,
                    rate: buffer.sampleRate,
                    channels: buffer.numberOfChannels,
                    maxError,
                };
            }

            const session = collaborationStores.collaborationStore.value;
            return {
                raw,
                projected,
                project: project.projectStore.value?.projectId,
                rawProject: doc?.projectMeta?.projectId,
                session: session?.sessionId,
                status: session?.connectionStatus,
                peers: session?.peers.filter((peer) => peer.isConnected).length ?? 0,
                bytes: blob?.size ?? null,
                wavDigest,
                pcm,
            };
        },
        { entry: ENTRY, hash: HASH, name: NAME, expected: WAV.toString('base64'), digest }
    );
}

async function partialChunk(page: Page, ownerId: string) {
    return page.evaluate(
        async ({ ownerId, hash }) => {
            const database = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open('sourdaw-collaboration-partial-assets', 1);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error ?? new Error('Could not open partial asset database'));
            });
            try {
                if (!database.objectStoreNames.contains('transfers')) {
                    return null;
                }
                return await new Promise<{ ownerId: string; hash: string; indices: number[]; bytes: number } | null>(
                    (resolve, reject) => {
                        const transaction = database.transaction(['transfers', 'chunks'], 'readonly');
                        const metadata = transaction.objectStore('transfers').get([ownerId, hash]);
                        const chunks = transaction.objectStore('chunks').getAll();
                        transaction.onerror = () => reject(transaction.error ?? new Error('Partial asset read failed'));
                        transaction.onabort = () =>
                            reject(transaction.error ?? new Error('Partial asset read aborted'));
                        transaction.oncomplete = () => {
                            const entry = metadata.result;
                            if (!entry) {
                                resolve(null);
                                return;
                            }
                            const matching = chunks.result.filter(
                                (chunk) =>
                                    chunk.ownerId === ownerId &&
                                    chunk.hash === hash &&
                                    chunk.generation === entry.generation
                            );
                            resolve({
                                ownerId: entry.ownerId,
                                hash: entry.hash,
                                indices: matching.map((chunk) => chunk.index),
                                bytes: matching.reduce((total, chunk) => total + chunk.data.byteLength, 0),
                            });
                        };
                    }
                );
            } finally {
                database.close();
            }
        },
        { ownerId, hash: HASH }
    );
}

async function panel(page: Page) {
    await page.getByTestId('toggle-collaboration').click();
    const dialog = page.getByRole('dialog', { name: 'Collaborate' });
    await expect(dialog).toBeVisible();
    return dialog;
}

async function join(host: Page, guest: Page) {
    const hostPanel = await panel(host);
    await hostPanel.getByRole('button', { name: 'Copy Invite', exact: true }).click();
    const invite = await hostPanel.locator('code[aria-label]').getAttribute('aria-label');
    expect(invite).toBeTruthy();
    const guestPanel = await panel(guest);
    await guestPanel.getByPlaceholder('Paste invite', { exact: true }).fill(invite!);
    await guestPanel.getByRole('button', { name: 'Join Session', exact: true }).click();
    const answer = await guestPanel.locator('code[aria-label]').getAttribute('aria-label');
    expect(answer).toBeTruthy();
    await hostPanel.getByPlaceholder('Paste answer here', { exact: true }).fill(answer!);
    await hostPanel.getByRole('button', { name: 'Accept Answer', exact: true }).click();
    const expected = await state(host);
    expect(expected.session).toBeTruthy();
    expect(expected.project).toBeTruthy();
    for (const page of [host, guest]) {
        await expect
            .poll(
                async () => {
                    const current = await state(page);
                    return [current.status, current.peers, current.session, current.project, current.rawProject];
                },
                { timeout: 38_000 }
            )
            .toEqual(['connected', 1, expected.session, expected.project, expected.project]);
        const dialog = page.getByRole('dialog', { name: 'Collaborate' });
        if (await dialog.isVisible()) {
            await page.getByTestId('toggle-collaboration').click();
        }
        await expect(dialog).toBeHidden();
    }
    return expected;
}

async function importFixture(page: Page) {
    await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+k`);
    await page.getByTestId('command-palette-input').fill('Add Audio Track');
    await page.getByRole('option').and(page.locator('#command-palette-option-add-audio-track')).click();
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(1);
    await tracks.getByRole('row').first().click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    await (await chooser).setFiles({ name: `${NAME}.wav`, mimeType: 'audio/wav', buffer: WAV });
}

test('guest resumes only the missing asset chunk after Leave and rejoin to the living host', async ({
    browser,
    baseURL,
}) => {
    test.setTimeout(180_000);
    const hostContext = await browser.newContext({ baseURL });
    try {
        const guestContext = await browser.newContext({ baseURL });
        try {
            const host = await hostContext.newPage();
            const guest = await guestContext.newPage();
            for (const page of [host, guest]) {
                await installWireProbe(page, page === host);
                await setupWorkspace(page);
                await launch_new_project_via_ui(page);
            }
            const hostPanel = await panel(host);
            await hostPanel.getByRole('button', { name: 'Start Session', exact: true }).click();
            await host.getByTestId('toggle-collaboration').click();
            const initial = await join(host, guest);
            await importFixture(host);
            await expect
                .poll(async () => {
                    const current = await state(host);
                    return [current.raw.length, current.projected.length, current.bytes, current.pcm?.frames];
                })
                .toEqual([1, 1, WAV.length, FRAMES]);
            const imported = await state(host, true);
            expect(imported.raw).toEqual(imported.projected);
            expect(imported.raw[0]).toMatchObject({ assetHash: HASH });
            expect(imported.raw[0].id).toBeTruthy();
            expect(imported.raw[0].audioBufferId).toBeTruthy();
            expect(imported.wavDigest).toBe(DIGEST);
            expect(imported.pcm).toEqual({ frames: FRAMES, rate: RATE, channels: 1, maxError: 0 });
            await expect
                .poll(async () => {
                    const current = await state(guest);
                    return [current.raw, current.projected];
                })
                .toEqual([imported.raw, imported.projected]);
            expect(await state(guest)).toMatchObject({ bytes: null, pcm: null });
            await guest.getByTestId('transport-play').click();
            await expect.poll(() => host.evaluate(() => window.reconnectProbe?.blocked)).toBeGreaterThan(0);
            await expect
                .poll(() => partialChunk(guest, initial.project!))
                .toEqual({
                    ownerId: initial.project,
                    hash: HASH,
                    indices: [0],
                    bytes: CHUNK_BYTES,
                });
            expect(await state(guest)).toMatchObject({ bytes: null, pcm: null });
            const firstRequests = await guest.evaluate(() => window.reconnectProbe?.requests);
            if (!firstRequests) {
                throw new Error('Guest wire probe was not installed');
            }
            expect(firstRequests).toHaveLength(1);
            expect(firstRequests[0]).toMatchObject({ hash: HASH, missingChunks: [] });
            await guest.getByTestId('transport-stop').click();
            const guestPanel = await panel(guest);
            await guestPanel.getByRole('button', { name: 'Leave Session', exact: true }).click();
            await expect.poll(async () => (await state(guest)).status).toBe('disconnected');
            expect(await state(guest)).toMatchObject({
                project: initial.project,
                rawProject: initial.project,
                raw: imported.raw,
                projected: imported.projected,
                bytes: null,
                pcm: null,
            });
            const remainingPanel = guest.getByRole('dialog', { name: 'Collaborate' });
            if (await remainingPanel.isVisible()) {
                await guest.getByTestId('toggle-collaboration').click();
            }
            await expect(remainingPanel).toBeHidden();
            await expect.poll(async () => (await state(host)).peers).toBe(0);
            expect(await state(host)).toMatchObject({
                session: initial.session,
                project: initial.project,
                raw: imported.raw,
            });
            await join(host, guest);
            expect(await state(guest)).toMatchObject({
                session: initial.session,
                project: initial.project,
                raw: imported.raw,
                projected: imported.projected,
                bytes: null,
                pcm: null,
            });
            await guest.getByTestId('transport-play').click();
            await expect
                .poll(
                    async () => {
                        const current = await state(guest);
                        return [current.bytes, current.pcm?.frames];
                    },
                    { timeout: 38_000 }
                )
                .toEqual([WAV.length, FRAMES]);
            const requests = await guest.evaluate(() => window.reconnectProbe?.requests);
            if (!requests) {
                throw new Error('Guest wire probe disappeared after reconnect');
            }
            expect(requests).toHaveLength(2);
            expect(requests[1]).toMatchObject({ hash: HASH, missingChunks: [1] });
            expect(requests[1].attemptToken).not.toBe(requests[0].attemptToken);
            const received = await state(guest, true);
            expect(received.wavDigest).toBe(DIGEST);
            expect(received.pcm).toEqual(imported.pcm);
            expect(received.raw).toEqual(imported.raw);
            expect(received.projected).toEqual(imported.projected);
        } finally {
            await guestContext.close();
        }
    } finally {
        await hostContext.close();
    }
});
