import { createHash } from 'node:crypto';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { add_midi_track, launch_new_project, launch_new_project_via_ui, setupWorkspace } from './e2eUtils';

const FIXTURE_NAME = 'Four bar click loop';
const SAMPLE_RATE = 48_000;
const SOURCE_BEATS = 16;
const SOURCE_BPM = 120;
const PROJECT_BPM = 100;
const DROP_BEAT = 4;
const HYDRATION_ENTRY = isBuiltE2eShardRun(env)
    ? '/e2e/persisted-hydration.js'
    : '/tests/e2e/persistedHydrationEntry.ts';

type HydrationEntry = typeof import('./persistedHydrationEntry');
type Track = NonNullable<HydrationEntry['arrangement']['trackStore']['value']>['tracks'][number];

function fourBarWav(quarterFrames = SAMPLE_RATE / 2): Buffer {
    const dataBytes = SOURCE_BEATS * quarterFrames * 2;
    const wav = Buffer.alloc(44 + dataBytes);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(SAMPLE_RATE, 24);
    wav.writeUInt32LE(SAMPLE_RATE * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(dataBytes, 40);
    for (let beat = 0; beat < SOURCE_BEATS; beat++) {
        wav.writeInt16LE(16_384, 44 + beat * quarterFrames * 2);
    }
    return wav;
}

const FIXTURE_WAV = fourBarWav();

async function chooseLibraryFolder(page: Page, includeOther = false): Promise<void> {
    await page.evaluate(
        async ({ name, wav, otherWav, includeOther }) => {
            const root = await navigator.storage.getDirectory();
            const folder = await root.getDirectoryHandle('Sync placement samples', { create: true });
            const filenames = [`${name}.wav`];
            if (includeOther) {
                filenames.push('Other loop.wav');
            }
            for (const filename of filenames) {
                const file = await folder.getFileHandle(filename, { create: true });
                const writer = await file.createWritable();
                await writer.write(
                    Uint8Array.from(atob(filename === 'Other loop.wav' ? otherWav : wav), (character) =>
                        character.charCodeAt(0)
                    )
                );
                await writer.close();
            }
            Object.defineProperty(window, 'showDirectoryPicker', {
                configurable: true,
                value: () => Promise.resolve(folder),
            });
        },
        {
            name: FIXTURE_NAME,
            wav: FIXTURE_WAV.toString('base64'),
            otherWav: fourBarWav(32_000).toString('base64'),
            includeOther,
        }
    );
}

test('keeps each Source BPM draft across Browser tabs until the Browser closes', async ({ page }) => {
    await setupWorkspace(page);
    await launch_new_project(page);
    const panel = page.getByRole('complementary', { name: 'Browser panel' });
    if (!(await panel.isVisible())) {
        await page.getByRole('button', { name: /Toggle browser/i }).click();
    }
    await panel.getByRole('tab', { name: 'Library', exact: true }).click();
    await chooseLibraryFolder(page, true);
    await panel.getByRole('button', { name: 'Connect Folder', exact: true }).first().click();
    const row = panel.getByRole('option', { name: `Sample ${FIXTURE_NAME}`, exact: true });
    const other = panel.getByRole('option', { name: 'Sample Other loop', exact: true });
    await expect(row).toBeVisible();
    await expect(other).toBeVisible();
    const sync = panel.getByRole('checkbox', { name: 'Sync to project tempo' });
    const bpm = panel.getByRole('spinbutton', { name: 'Source BPM' });
    await sync.check();
    await row.focus();
    await bpm.fill('120');
    await other.focus();
    await expect(bpm).toHaveValue('');
    await bpm.fill('90');
    for (const [away, back] of [
        ['Instruments', 'Library'],
        ['Imported', 'Folders'],
    ]) {
        await panel.getByRole('tab', { name: away, exact: true }).click();
        await panel.getByRole('tab', { name: back, exact: true }).click();
        await expect(sync).not.toBeChecked();
        await sync.check();
        await row.focus();
        await expect(bpm).toHaveValue('120');
        await other.focus();
        await expect(bpm).toHaveValue('90');
    }
    await page.evaluate(
        async ({ name, wav }) => {
            const root = await navigator.storage.getDirectory();
            const folder = await root.getDirectoryHandle('Sync placement samples');
            const file = await folder.getFileHandle(`${name}.wav`);
            const before = (await file.getFile()).lastModified;
            const writer = await file.createWritable();
            await writer.write(Uint8Array.from(atob(wav), (character) => character.charCodeAt(0)));
            await writer.close();
            if ((await file.getFile()).lastModified === before) {
                throw new Error('Replacement must have a distinct modification time');
            }
        },
        { name: FIXTURE_NAME, wav: FIXTURE_WAV.toString('base64') }
    );
    await panel.getByRole('button', { name: 'Rescan Sync placement samples' }).click();
    await row.focus();
    await expect(bpm).toHaveValue('');
    await other.focus();
    await expect(bpm).toHaveValue('90');
    await page.getByRole('button', { name: /Toggle browser/i }).click();
    await page.getByRole('button', { name: /Toggle browser/i }).click();
    await panel.getByRole('tab', { name: 'Library', exact: true }).click();
    await expect(sync).not.toBeChecked();
    await sync.check();
    await other.focus();
    await expect(bpm).toHaveValue('');
});

async function readPlacement(page: Page) {
    return page.evaluate(
        async ({ entry, name }) => {
            const { arrangement, audio, command, crdt }: HydrationEntry = await import(entry);
            const selectClips = (tracks: Track[]) =>
                tracks.flatMap((track) => track.clips.filter((clip) => clip.name === name));
            const raw = crdt.getCrdtDoc<{ tracks?: { tracks: Track[] } }>('root')?.tracks?.tracks;
            const projected = arrangement.trackStore.value?.tracks;
            if (!raw || !projected) {
                throw new Error('Placement requires live CRDT and Arrangement authorities');
            }
            const projectedClips = selectClips(projected);
            const bufferId = projectedClips[0]?.audioBufferId;
            const buffer = bufferId ? audio.getCachedAudioBuffer({ bufferId }) : undefined;
            return {
                rawClips: selectClips(raw),
                projectedClips,
                rawTrackIds: raw.map((track) => track.id),
                trackIds: projected.map((track) => track.id),
                undoEntries: command.captureUndoHistory().past.map((entry) => ({
                    groupId: entry.groupId,
                    type: entry.kind === 'action' ? entry.action.type : entry.kind,
                })),
                bufferLength: buffer?.length,
                bufferSampleRate: buffer?.sampleRate,
            };
        },
        { entry: HYDRATION_ENTRY, name: FIXTURE_NAME }
    );
}

async function setProjectTempo(page: Page): Promise<void> {
    const tempoToggle = page.getByRole('button', { name: 'Toggle tempo map' });
    await tempoToggle.click();
    const tempo = page.getByRole('dialog', { name: 'Tempo map editor' });
    await tempo.getByRole('spinbutton', { name: 'New tempo change beat' }).fill('0');
    await tempo.getByRole('spinbutton', { name: 'New tempo change BPM' }).fill(String(PROJECT_BPM));
    await tempo.getByRole('button', { name: 'Add tempo change', exact: true }).click();
    await expect(tempo.getByRole('button', { name: `${PROJECT_BPM} BPM at beat 0. Click to edit.` })).toBeVisible();
    await tempoToggle.click();
}

async function dragSyncedLoop(page: Page): Promise<void> {
    const panel = page.getByRole('complementary', { name: 'Browser panel' });
    if (!(await panel.isVisible())) {
        await page.getByRole('button', { name: /Toggle browser/i }).click();
    }
    await panel.getByRole('tab', { name: 'Library', exact: true }).click();
    await chooseLibraryFolder(page);
    await panel.getByRole('button', { name: 'Connect Folder', exact: true }).first().click();
    const row = panel.getByRole('option', { name: `Sample ${FIXTURE_NAME}`, exact: true });
    await expect(row).toBeVisible();
    await panel.getByRole('checkbox', { name: 'Sync to project tempo' }).check();
    await panel.getByRole('spinbutton', { name: 'Source BPM' }).fill(String(SOURCE_BPM));

    const timeline = page.getByLabel('Timeline editor surface');
    await expect(timeline).toBeVisible();
    const bounds = await timeline.boundingBox();
    if (!bounds) {
        throw new Error('The Arrangement timeline has no visible bounds');
    }
    const dropX = await page.evaluate(
        async ({ entry, beat }) => {
            const { arrangement }: HydrationEntry = await import(entry);
            const view = arrangement.timelineViewStore.value;
            if (!view) {
                throw new Error('The Arrangement timeline has no view state');
            }
            return beat * view.pixelsPerBeat - view.scrollX;
        },
        { entry: HYDRATION_ENTRY, beat: DROP_BEAT + 0.6 }
    );

    await row.getByText(FIXTURE_NAME, { exact: true }).dragTo(timeline, {
        targetPosition: { x: dropX, y: bounds.height - 28 },
    });
}

test('dragging a Sync Library row places the source beat span in one undoable edit', async ({ page }) => {
    await setupWorkspace(page);
    await launch_new_project(page);
    await add_midi_track(page);

    await setProjectTempo(page);
    const before = await readPlacement(page);
    expect(before.rawClips).toEqual([]);
    await dragSyncedLoop(page);
    await expect.poll(async () => (await readPlacement(page)).rawClips.length).toBe(1);
    await expect(page.getByText('Importing audio…', { exact: true })).toBeHidden();
    const placed = await readPlacement(page);
    expect(placed.rawClips).toEqual(placed.projectedClips);
    expect(placed.rawClips[0]).toMatchObject({
        startBeat: DROP_BEAT,
        endBeat: DROP_BEAT + SOURCE_BEATS,
        stretchMode: 'repitch',
        stretchRatio: PROJECT_BPM / SOURCE_BPM,
        audioOffsetSeconds: 0,
    });
    expect(placed.bufferLength).toBe(SOURCE_BEATS * (SAMPLE_RATE / 2));
    expect(placed.bufferSampleRate).toBe(SAMPLE_RATE);
    expect(placed.trackIds).toHaveLength(before.trackIds.length + 1);
    const dropUndo = placed.undoEntries.slice(before.undoEntries.length);
    expect(dropUndo.map((entry) => entry.type)).toEqual(['addTrack', 'addClip']);
    expect(dropUndo[0]?.groupId).toMatch(/^timeline-drop-/);
    expect(dropUndo[1]?.groupId).toBe(dropUndo[0]?.groupId);

    await page.getByTestId('transport-undo').click();
    await expect.poll(() => readPlacement(page)).toEqual(before);

    await page.getByTestId('transport-redo').click();
    await expect.poll(() => readPlacement(page)).toEqual(placed);
});

async function readPeerState(page: Page, assetHash: string, bufferId?: string, digest = false) {
    let wav: string | null = null;
    if (digest) {
        wav = FIXTURE_WAV.toString('base64');
    }
    return page.evaluate(
        async ({ entry, name, assetHash, bufferId, digest, wav }) => {
            const { arrangement, audio, collaboration, collaborationStores, crdt, project, transport }: HydrationEntry =
                await import(entry);
            const doc = crdt.getCrdtDoc<{
                tracks?: { tracks: Track[] };
                projectMeta?: { projectId: string };
                tempoMap?: { changes: { beat: number; tempo: number }[] };
            }>('root');
            const raw = doc?.tracks?.tracks;
            const projected = arrangement.trackStore.value?.tracks;
            if (!raw || !projected) {
                throw new Error('Missing live project authorities');
            }
            const clips = (tracks: Track[]) =>
                tracks.flatMap((track) => track.clips.filter((clip) => clip.name === name));
            const projectedClips = clips(projected);
            const id = bufferId ?? projectedClips[0]?.audioBufferId;
            const buffer = id ? audio.getCachedAudioBuffer({ bufferId: id }) : undefined;
            const asset = collaboration.getAssetTransfer()?.getAsset(assetHash);
            const maxPcmError = () => {
                if (!buffer || !wav) {
                    return null;
                }
                const bytes = Uint8Array.from(atob(wav), (character) => character.charCodeAt(0));
                const source = new DataView(bytes.buffer);
                const samples = buffer.getChannelData(0);
                let maxError = 0;
                for (let frame = 0; frame < samples.length; frame++) {
                    maxError = Math.max(
                        maxError,
                        Math.abs(samples[frame] - source.getInt16(44 + frame * 2, true) / 32768)
                    );
                }
                return maxError;
            };
            const sha256 = async (bytes: BufferSource) =>
                Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) =>
                    byte.toString(16).padStart(2, '0')
                ).join('');
            let wavDigest: string | null = null;
            if (digest && asset) {
                wavDigest = await sha256(await asset.arrayBuffer());
            }
            let pcm: {
                frames: number;
                sampleRate: number;
                channels: number;
                digest: string | null;
                maxError: number | null;
            } | null = null;
            if (buffer) {
                let pcmDigest: string | null = null;
                let maxError: number | null = null;
                if (digest) {
                    pcmDigest = await sha256(buffer.getChannelData(0).slice());
                    maxError = maxPcmError();
                }
                pcm = {
                    frames: buffer.length,
                    sampleRate: buffer.sampleRate,
                    channels: buffer.numberOfChannels,
                    digest: pcmDigest,
                    maxError,
                };
            }
            return {
                rawClips: clips(raw),
                projectedClips,
                connectionStatus: collaborationStores.collaborationStore.value?.connectionStatus,
                peerCount:
                    collaborationStores.collaborationStore.value?.peers.filter((peer) => peer.isConnected).length ?? 0,
                workingProjectId: project.projectStore.value?.projectId,
                rawProjectId: doc.projectMeta?.projectId,
                rawIds: raw.map((track) => track.id),
                projectedIds: projected.map((track) => track.id),
                rawTempo: doc.tempoMap?.changes.find((change) => change.beat === 0)?.tempo ?? null,
                tempo: transport.readTempoAtBeat({ beat: 4 }),
                beat: transport.playheadPositionRef.current,
                bytes: asset?.size ?? null,
                wavDigest,
                pcm,
            };
        },
        {
            entry: HYDRATION_ENTRY,
            name: FIXTURE_NAME,
            assetHash,
            bufferId,
            digest,
            wav,
        }
    );
}

async function openCollaboration(page: Page) {
    await page.getByTestId('toggle-collaboration').click();
    const panel = page.getByRole('dialog', { name: 'Collaborate' });
    await expect(panel).toBeVisible();
    return panel;
}

test.describe('connected peer Sync placement', () => {
    test('converges placement and source media through ordinary peer playback', async ({ browser, baseURL }) => {
        test.setTimeout(120_000);
        const hostContext = await browser.newContext({ baseURL });
        const peerContext = await browser.newContext({ baseURL });
        try {
            const host = await hostContext.newPage();
            const peer = await peerContext.newPage();
            for (const page of [host, peer]) {
                await page.addInitScript(() => {
                    const NativePeerConnection = window.RTCPeerConnection;
                    window.RTCPeerConnection = class extends NativePeerConnection {
                        constructor(configuration?: RTCConfiguration) {
                            super({ ...configuration, iceServers: [] });
                        }
                    };
                });
                await setupWorkspace(page);
                await launch_new_project_via_ui(page);
            }
            const assetDigest = createHash('sha256').update(FIXTURE_WAV).digest('hex');
            const assetHash = `sha256:${assetDigest}`;
            const hostBeforeJoin = await readPeerState(host, assetHash);
            const peerBeforeJoin = await readPeerState(peer, assetHash);
            expect(hostBeforeJoin.workingProjectId).toBeTruthy();
            expect(peerBeforeJoin.workingProjectId).toBeTruthy();
            expect(peerBeforeJoin.workingProjectId).not.toBe(hostBeforeJoin.workingProjectId);
            const hostPanel = await openCollaboration(host);
            await hostPanel.getByRole('button', { name: 'Start Session', exact: true }).click();
            const peerPanel = await openCollaboration(peer);
            await hostPanel.getByRole('button', { name: 'Copy Invite', exact: true }).click();
            const invite = await hostPanel.locator('code[aria-label]').getAttribute('aria-label');
            if (!invite) {
                throw new Error('Host invite was absent');
            }
            await peerPanel.getByPlaceholder('Paste invite', { exact: true }).fill(invite);
            await peerPanel.getByRole('button', { name: 'Join Session', exact: true }).click();
            const answer = await peerPanel.locator('code[aria-label]').getAttribute('aria-label');
            if (!answer) {
                throw new Error('Peer answer was absent');
            }
            await hostPanel.getByPlaceholder('Paste answer here', { exact: true }).fill(answer);
            await hostPanel.getByRole('button', { name: 'Accept Answer', exact: true }).click();
            for (const page of [host, peer]) {
                await expect
                    .poll(
                        async () => {
                            const state = await readPeerState(page, assetHash);
                            return [
                                state.connectionStatus,
                                state.peerCount,
                                state.workingProjectId,
                                state.rawProjectId,
                            ];
                        },
                        { message: 'connected peers adopt the host project', timeout: 38_000 }
                    )
                    .toEqual(['connected', 1, hostBeforeJoin.workingProjectId, hostBeforeJoin.workingProjectId]);
                if (await page.getByRole('dialog', { name: 'Collaborate' }).isVisible()) {
                    await page.getByTestId('toggle-collaboration').click();
                }
            }

            const initial = await readPeerState(host, assetHash);
            const peerInitial = await readPeerState(peer, assetHash);
            expect(initial.rawClips).toEqual([]);
            expect(peerInitial.rawClips).toEqual([]);
            expect(peerInitial.bytes).toBeNull();
            await add_midi_track(host);
            let trackId = '';
            await expect
                .poll(
                    async () => {
                        const state = await readPeerState(host, assetHash);
                        trackId =
                            state.rawIds.find(
                                (id) => !initial.rawIds.includes(id) && state.projectedIds.includes(id)
                            ) ?? '';
                        return trackId !== '';
                    },
                    { message: 'host ordinary track edit reaches both authorities', timeout: 38_000 }
                )
                .toBe(true);
            await expect
                .poll(
                    async () => {
                        const state = await readPeerState(peer, assetHash);
                        return state.rawIds.includes(trackId) && state.projectedIds.includes(trackId);
                    },
                    { message: 'peer ordinary track edit converges', timeout: 38_000 }
                )
                .toBe(true);
            expect((await readPeerState(host, assetHash)).tempo).toBe(SOURCE_BPM);
            expect((await readPeerState(peer, assetHash)).tempo).toBe(SOURCE_BPM);
            await setProjectTempo(host);
            for (const page of [host, peer]) {
                await expect
                    .poll(
                        async () => {
                            const state = await readPeerState(page, assetHash);
                            return [state.rawTempo, state.tempo];
                        },
                        { message: 'beat-zero and projected drop tempo converge', timeout: 38_000 }
                    )
                    .toEqual([100, 100]);
            }

            await dragSyncedLoop(host);
            await expect
                .poll(
                    async () => {
                        const state = await readPeerState(host, assetHash);
                        return (
                            state.rawClips.length === 1 &&
                            state.projectedClips.length === 1 &&
                            !!state.bytes &&
                            !!state.pcm
                        );
                    },
                    { message: 'host synced placement and source media', timeout: 38_000 }
                )
                .toBe(true);
            const placed = await readPeerState(host, assetHash, undefined, true);
            expect(placed.rawClips).toEqual(placed.projectedClips);
            const clip = placed.rawClips[0];
            expect(clip).toMatchObject({
                assetHash,
                startBeat: 4,
                endBeat: 20,
                stretchMode: 'repitch',
                stretchRatio: 5 / 6,
                audioOffsetSeconds: 0,
            });
            expect(clip.id).toBeTruthy();
            expect(clip.audioBufferId).toBeTruthy();
            expect(placed.wavDigest).toBe(assetDigest);
            expect(placed.pcm).toMatchObject({ frames: 384_000, sampleRate: SAMPLE_RATE, channels: 1 });
            // Browser decoders may normalize positive PCM by 32767 instead of 32768.
            expect(placed.pcm?.maxError).toBeLessThanOrEqual(1 / 32767);
            await expect
                .poll(
                    async () => {
                        const state = await readPeerState(peer, assetHash, clip.audioBufferId);
                        return [state.rawClips, state.projectedClips];
                    },
                    { message: 'peer synced placement converges in both authorities', timeout: 38_000 }
                )
                .toEqual([placed.rawClips, placed.projectedClips]);
            const beforePlay = await readPeerState(peer, assetHash, clip.audioBufferId);
            expect(beforePlay.bytes).toBeNull();
            expect(beforePlay.pcm).toBeNull();
            await peer.getByTestId('transport-play').click();
            await expect
                .poll(
                    async () => {
                        const state = await readPeerState(peer, assetHash, clip.audioBufferId);
                        return state.beat >= DROP_BEAT && !!state.bytes && !!state.pcm;
                    },
                    { message: 'peer playback crosses placement and receives media', timeout: 38_000 }
                )
                .toBe(true);
            const played = await readPeerState(peer, assetHash, clip.audioBufferId, true);
            expect(played.wavDigest).toBe(assetDigest);
            expect(played.pcm).toMatchObject({ frames: 384_000, sampleRate: SAMPLE_RATE, channels: 1 });
            expect(played.pcm?.maxError).toBeLessThanOrEqual(1 / 32767);
            expect(played.pcm?.digest).toBe(placed.pcm?.digest);
            expect(played.rawClips).toEqual(placed.rawClips);
            expect(played.projectedClips).toEqual(placed.projectedClips);
        } finally {
            await hostContext.close();
            await peerContext.close();
        }
    });
});
