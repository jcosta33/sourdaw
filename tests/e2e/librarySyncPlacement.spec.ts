import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';

import { type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';
import { add_midi_track, launch_new_project, launch_new_project_via_ui, setupWorkspace } from './e2eUtils';

const ROOT = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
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
type Pulse = { frame: number; peak: number };
type AudioTap = { rate: number; pulses: Pulse[]; last: number | null; frontier: number };

function fourBarWav(quarterFrames = SAMPLE_RATE / 2, accented = false): Buffer {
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
        if (accented) {
            // Start each click after the clip-entry micro-fade.
            for (let offset = 0; offset < 128; offset++) {
                const amplitude = (beat % 4 === 0 ? 21_000 : 12_000) * (1 - offset / 128);
                wav.writeInt16LE(
                    Math.round(amplitude * Math.cos((offset * Math.PI) / 8)),
                    44 + (beat * quarterFrames + 256 + offset) * 2
                );
            }
        } else {
            wav.writeInt16LE(16_384, 44 + beat * quarterFrames * 2);
        }
    }
    return wav;
}

const FIXTURE_WAV = fourBarWav();

async function chooseLibraryFolder(page: Page, includeOther = false, wav = FIXTURE_WAV): Promise<void> {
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
            wav: wav.toString('base64'),
            otherWav: fourBarWav(32_000).toString('base64'),
            includeOther,
        }
    );
}

const SOURCE_BPM_FIGURE = /^Source BPM .*, type to change$/;

async function enterSourceBpm(panel: Locator, value: string): Promise<void> {
    await panel.getByRole('button', { name: SOURCE_BPM_FIGURE }).click();
    const input = panel.getByRole('spinbutton', { name: 'Source BPM' });
    await input.fill(value);
    await input.press('Enter');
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
    const sync = panel.getByRole('button', { name: 'Sync to project tempo' });
    const bpm = panel.getByRole('button', { name: SOURCE_BPM_FIGURE });
    await sync.click();
    await row.focus();
    await enterSourceBpm(panel, '120');
    await other.focus();
    await expect(bpm).toHaveAccessibleName('Source BPM unknown, type to change');
    await enterSourceBpm(panel, '90');
    for (const [away, back] of [
        ['Instruments', 'Library'],
        ['Imported', 'Folders'],
    ]) {
        await panel.getByRole('tab', { name: away, exact: true }).click();
        await panel.getByRole('tab', { name: back, exact: true }).click();
        await expect(sync).toHaveAttribute('aria-pressed', 'false');
        await sync.click();
        await row.focus();
        await expect(bpm).toHaveAccessibleName('Source BPM 120, type to change');
        await other.focus();
        await expect(bpm).toHaveAccessibleName('Source BPM 90, type to change');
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
    await panel.getByRole('button', { name: 'Back to Folders from Sync placement samples', exact: true }).click();
    const rootRow = panel.getByRole('button', { name: /^Library folder Sync placement samples,/ });
    await rootRow.hover();
    await panel.getByRole('button', { name: 'Options for Sync placement samples', exact: true }).click();
    await panel.getByRole('menuitem', { name: 'Rescan', exact: true }).click();
    await rootRow.click();
    await row.focus();
    await expect(bpm).toHaveAccessibleName('Source BPM unknown, type to change');
    await other.focus();
    await expect(bpm).toHaveAccessibleName('Source BPM 90, type to change');
    await page.getByRole('button', { name: /Toggle browser/i }).click();
    await page.getByRole('button', { name: /Toggle browser/i }).click();
    await panel.getByRole('tab', { name: 'Library', exact: true }).click();
    await expect(sync).toHaveAttribute('aria-pressed', 'false');
    await sync.click();
    await other.focus();
    await expect(bpm).toHaveAccessibleName('Source BPM unknown, type to change');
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
    const tempoToggle = page.getByTestId('transport-tempo');
    await tempoToggle.click();
    const tempo = page.getByRole('region', { name: 'Tempo map editor' });
    await tempo.getByRole('spinbutton', { name: 'New tempo change beat' }).fill('0');
    await tempo.getByRole('spinbutton', { name: 'New tempo change BPM' }).fill(String(PROJECT_BPM));
    await tempo.getByRole('button', { name: 'Add tempo change', exact: true }).click();
    await expect(tempo.getByRole('button', { name: `${PROJECT_BPM} BPM at beat 0. Click to edit.` })).toBeVisible();
    await tempoToggle.click();
}

async function dragSyncedLoop(page: Page, wav = FIXTURE_WAV): Promise<void> {
    const panel = page.getByRole('complementary', { name: 'Browser panel' });
    if (!(await panel.isVisible())) {
        await page.getByRole('button', { name: /Toggle browser/i }).click();
    }
    await panel.getByRole('tab', { name: 'Library', exact: true }).click();
    await chooseLibraryFolder(page, false, wav);
    await panel.getByRole('button', { name: 'Connect Folder', exact: true }).first().click();
    const row = panel.getByRole('option', { name: `Sample ${FIXTURE_NAME}`, exact: true });
    await expect(row).toBeVisible();
    await panel.getByRole('button', { name: 'Sync to project tempo' }).click();
    await enterSourceBpm(panel, String(SOURCE_BPM));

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

async function readColdState(page: Page, bufferId?: string, wav?: Buffer) {
    return page.evaluate(
        async ({ entry, name, bufferId, wav }) => {
            const { arrangement, audio, crdt, project, command, transport }: HydrationEntry = await import(entry);
            const doc = crdt.getCrdtDoc<{ tracks?: { tracks: Track[] } }>('root');
            const tracks = arrangement.trackStore.value?.tracks;
            const rawTracks = doc?.tracks?.tracks;
            if (!tracks || !rawTracks) {
                throw new Error('Missing project authorities');
            }
            const clips = (items: Track[]) =>
                items.flatMap((track) => track.clips.filter((clip) => clip.name === name));
            const projected = clips(tracks);
            const owner = tracks.find((track) => track.clips.some((clip) => clip.name === name));
            const id = bufferId ?? projected[0]?.audioBufferId;
            const buffer = id ? audio.getCachedAudioBuffer({ bufferId: id }) : undefined;
            let maxError: number | null = null;
            if (buffer && wav) {
                const bytes = Uint8Array.from(atob(wav), (character) => character.charCodeAt(0));
                const data = new DataView(bytes.buffer);
                const samples = buffer.getChannelData(0);
                maxError = 0;
                for (let frame = 0; frame < samples.length; frame++) {
                    maxError = Math.max(
                        maxError,
                        Math.abs(samples[frame] - data.getInt16(44 + frame * 2, true) / 32768)
                    );
                }
            }
            return {
                raw: clips(rawTracks),
                projected,
                owner: owner?.name,
                ownerId: owner?.id,
                view: arrangement.timelineViewStore.value,
                buffer: buffer ? { length: buffer.length, rate: buffer.sampleRate, maxError } : null,
                projectId: project.projectStore.value?.projectId,
                position: transport.playheadPositionRef.current,
                pastAction: (() => {
                    const entry = command.captureUndoHistory().past.at(-1);
                    return entry?.kind === 'action' ? entry.action.type : undefined;
                })(),
                timeOrigin: performance.timeOrigin,
            };
        },
        { entry: HYDRATION_ENTRY, name: FIXTURE_NAME, bufferId, wav: wav?.toString('base64') }
    );
}

async function captureRestoredAudio(page: Page) {
    await page.evaluate(async (entry) => {
        const { audio }: HydrationEntry = await import(entry);
        const { context, masterAnalyser } = audio.readAudioEngine();
        const source = `class Tap extends AudioWorkletProcessor {
            process(inputs) {
                const samples = inputs[0][0] ?? [];
                const hits = [];
                for (let i = 0; i < samples.length; i++) {
                    if (Math.abs(samples[i]) >= 0.01) {
                        hits.push({ frame: currentFrame + i, peak: Math.abs(samples[i]) });
                    }
                }
                if (hits.length || currentFrame % 4096 === 0) {
                    this.port.postMessage({ hits, frame: currentFrame });
                }
                return true;
            }
        }
        registerProcessor('cold-undo-tap', Tap);`;
        const url = URL.createObjectURL(new Blob([source], { type: 'application/javascript' }));
        try {
            await context.audioWorklet.addModule(url);
        } finally {
            URL.revokeObjectURL(url);
        }
        const tap = new AudioWorkletNode(context, 'cold-undo-tap', { outputChannelCount: [1] });
        const sink = context.createGain();
        sink.gain.value = 0;
        masterAnalyser.connect(tap);
        tap.connect(sink);
        sink.connect(context.destination);
        const state: AudioTap = {
            rate: context.sampleRate,
            pulses: [],
            last: null,
            frontier: 0,
        };
        tap.port.onmessage = ({ data }: MessageEvent<{ hits: Pulse[]; frame: number }>) => {
            state.frontier = data.frame;
            for (const hit of data.hits) {
                if (state.last === null || hit.frame - state.last > state.rate / 20) {
                    state.pulses.push(hit);
                } else {
                    const pulse = state.pulses[state.pulses.length - 1];
                    pulse.peak = Math.max(pulse.peak, hit.peak);
                }
                state.last = hit.frame;
            }
        };
        Object.assign(window, { coldUndoTap: state });
    }, HYDRATION_ENTRY);
}

test('replays a synced Library loop after reopening with its clip removed', async ({ page }) => {
    test.setTimeout(120_000);
    const wav = fourBarWav(SAMPLE_RATE / 2, true);
    const assetHash = `sha256:${createHash('sha256').update(wav).digest('hex')}`;
    await setupWorkspace(page, { clearLocalStorage: false });
    await launch_new_project_via_ui(page);
    await add_midi_track(page);
    await setProjectTempo(page);
    await dragSyncedLoop(page, wav);
    await expect.poll(async () => (await readColdState(page)).raw.length).toBe(1);
    await expect(page.getByText('Importing audio…', { exact: true })).toBeHidden();
    const placed = await readColdState(page, undefined, wav);
    const clip = placed.raw[0];
    expect(placed.raw).toEqual(placed.projected);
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
    if (!placed.owner || !placed.ownerId) {
        throw new Error('Placed clip has no owning track');
    }
    expect(placed.buffer).toMatchObject({ length: 384_000, rate: SAMPLE_RATE });
    expect(placed.buffer?.maxError).toBe(0);
    const track = page
        .getByRole('grid', { name: 'Track list', exact: true })
        .locator('[role="row"][draggable="true"]')
        .filter({ has: page.getByText(placed.owner, { exact: true }) });
    await track.scrollIntoViewIfNeeded();
    const header = await track.getByRole('button', { name: `Mute ${placed.owner}`, exact: true }).boundingBox();
    const timeline = await page.getByLabel('Timeline editor surface').boundingBox();
    if (!header || !timeline || !placed.view) {
        throw new Error('Clip geometry is unavailable');
    }
    await page.mouse.click(
        timeline.x + 7 * placed.view.pixelsPerBeat - placed.view.scrollX,
        header.y + header.height / 2
    );
    await page.keyboard.press('Backspace');
    await expect.poll(async () => (await readColdState(page)).raw.length).toBe(0);
    const removed = await readColdState(page, clip.audioBufferId);
    expect(removed.projected).toEqual([]);
    expect(removed.pastAction).toBe('removeClip');
    expect(removed.projectId).toBeTruthy();
    await chooseProjectDirectory(page);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
    await page.getByTestId('command-palette-input').fill('Save Project');
    await page
        .getByRole('option')
        .filter({ has: page.getByText('Save Project', { exact: true }) })
        .click();
    await expect(page.locator('[title="Unsaved changes"]')).toBeHidden({ timeout: 45_000 });
    const response = await page.reload({ waitUntil: 'domcontentloaded' });
    expect(decodeURIComponent(response?.headers()['x-sourdaw-root'] ?? '')).toBe(ROOT);
    await expect(page.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 60_000 });
    const undo = page.getByTestId('transport-undo');
    const redo = page.getByTestId('transport-redo');
    await expect(undo).toBeEnabled({ timeout: 45_000 });
    const reopened = await readColdState(page, clip.audioBufferId);
    expect(reopened.projectId).toBe(removed.projectId);
    expect(reopened.timeOrigin).toBeGreaterThan(removed.timeOrigin);
    expect([reopened.raw, reopened.projected, reopened.buffer, reopened.pastAction]).toEqual([
        [],
        [],
        null,
        'removeClip',
    ]);
    await undo.click();
    await expect
        .poll(async () => (await readColdState(page, clip.audioBufferId)).buffer, { timeout: 45_000 })
        .not.toBeNull();
    const restored = await readColdState(page, clip.audioBufferId, wav);
    expect(restored.raw).toEqual(placed.raw);
    expect(restored.projected).toEqual(placed.projected);
    expect(restored.ownerId).toBe(placed.ownerId);
    expect(restored.buffer).toMatchObject({ length: 384_000, rate: SAMPLE_RATE });
    expect(restored.buffer?.maxError).toBe(0);
    await captureRestoredAudio(page);
    await page.getByTestId('transport-play').click();
    await expect.poll(async () => (await readColdState(page)).position, { timeout: 25_000 }).toBeGreaterThanOrEqual(21);
    const clock = await page.evaluate(async (entry) => {
        const { audio, transport }: HydrationEntry = await import(entry);
        const { context } = audio.readAudioEngine();
        return {
            frame: Math.floor(context.currentTime * context.sampleRate),
            beat: transport.playheadPositionRef.current,
        };
    }, HYDRATION_ENTRY);
    const readTap = () => page.evaluate(() => (window as unknown as { coldUndoTap: AudioTap }).coldUndoTap);
    await expect.poll(async () => (await readTap()).frontier).toBeGreaterThanOrEqual(clock.frame);
    const signal = await readTap();
    expect(signal.pulses).toHaveLength(16);
    const cadence = signal.pulses
        .slice(1)
        .map((pulse, index) => (pulse.frame - signal.pulses[index].frame) / signal.rate);
    for (const interval of cadence) {
        expect(interval).toBeGreaterThan(0.58);
        expect(interval).toBeLessThan(0.62);
    }
    const span = (signal.pulses[15].frame - signal.pulses[0].frame) / signal.rate;
    expect(span).toBeGreaterThan(8.975);
    expect(span).toBeLessThan(9.025);
    const ratios = signal.pulses.flatMap((pulse, index) =>
        index % 4 === 0 ? signal.pulses.slice(index + 1, index + 4).map((regular) => pulse.peak / regular.peak) : []
    );
    // The source accents are 21000/12000; allow for interpolation and output processing.
    for (const ratio of ratios) {
        expect(ratio).toBeGreaterThan(1.4);
        expect(ratio).toBeLessThan(2.1);
    }
    // The fixture has a flat 100 BPM map. The transport read may lag the audio clock by a UI frame.
    const expectedFirst = clock.frame - (clock.beat - DROP_BEAT) * (60 / PROJECT_BPM) * signal.rate;
    const expectedLast = clock.frame - (clock.beat - (DROP_BEAT + SOURCE_BEATS - 1)) * (60 / PROJECT_BPM) * signal.rate;
    expect(Math.abs(signal.pulses[0].frame - expectedFirst) / signal.rate).toBeLessThan(0.3);
    expect(Math.abs(signal.pulses[15].frame - expectedLast) / signal.rate).toBeLessThan(0.3);
    console.log(
        'Cold Undo browser PCM',
        JSON.stringify({
            ratios,
            span,
            firstOffsetSeconds: (signal.pulses[0].frame - expectedFirst) / signal.rate,
            lastOffsetSeconds: (signal.pulses[15].frame - expectedLast) / signal.rate,
        })
    );
    await page.getByTestId('transport-play').click();
    await redo.click();
    await expect.poll(async () => (await readColdState(page)).raw.length).toBe(0);
    expect((await readColdState(page)).projected).toEqual([]);
    await undo.click();
    await expect.poll(async () => (await readColdState(page)).raw).toEqual(placed.raw);
    const final = await readColdState(page, clip.audioBufferId, wav);
    expect(final.projected).toEqual(placed.projected);
    expect(final.ownerId).toBe(placed.ownerId);
    expect(final.buffer?.maxError).toBe(0);
});

async function readPeerReadiness(page: Page) {
    return page.evaluate(async (entry) => {
        const { collaborationStores, crdt, project, getDurableProjectOwnerId }: HydrationEntry = await import(entry);
        const doc = crdt.getCrdtDoc<{ projectMeta?: { projectId: string } }>('root');
        const session = collaborationStores.collaborationStore.value;
        return {
            connectionStatus: session?.connectionStatus,
            peerCount: session?.peers.filter((peer) => peer.isConnected).length ?? 0,
            workingProjectId: project.projectStore.value?.projectId,
            rawProjectId: doc?.projectMeta?.projectId,
            durableOwnerId: getDurableProjectOwnerId(),
        };
    }, HYDRATION_ENTRY);
}

async function readPeerState(page: Page, assetHash: string, bufferId?: string, digest = false) {
    let wav: string | null = null;
    if (digest) {
        wav = FIXTURE_WAV.toString('base64');
    }
    return page.evaluate(
        async ({ entry, name, assetHash, bufferId, digest, wav }) => {
            const { arrangement, audio, collaboration, crdt, transport }: HydrationEntry =
                await import(entry);
            const doc = crdt.getCrdtDoc<{
                tracks?: { tracks: Track[] };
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
            const hostBeforeJoin = await readPeerReadiness(host);
            const peerBeforeJoin = await readPeerReadiness(peer);
            expect(hostBeforeJoin.workingProjectId).toBeTruthy();
            expect(peerBeforeJoin.workingProjectId).toBeTruthy();
            expect(hostBeforeJoin.durableOwnerId).toBe(hostBeforeJoin.workingProjectId);
            expect(peerBeforeJoin.durableOwnerId).toBe(peerBeforeJoin.workingProjectId);
            expect(peerBeforeJoin.workingProjectId).not.toBe(hostBeforeJoin.workingProjectId);
            const hostPanel = await openCollaboration(host);
            await hostPanel.getByRole('button', { name: 'Start session', exact: true }).click();
            const peerPanel = await openCollaboration(peer);
            await hostPanel.getByRole('button', { name: 'Create invite', exact: true }).click();
            const invite = await hostPanel.locator('code[aria-label]').getAttribute('aria-label');
            if (!invite) {
                throw new Error('Host invite was absent');
            }
            await peerPanel.getByPlaceholder('Paste their invite', { exact: true }).fill(invite);
            await peerPanel.getByRole('button', { name: 'Join', exact: true }).click();
            const answer = await peerPanel.locator('code[aria-label]').getAttribute('aria-label');
            if (!answer) {
                throw new Error('Peer answer was absent');
            }
            await hostPanel.getByPlaceholder('Answer', { exact: true }).fill(answer);
            await hostPanel.getByRole('button', { name: 'Accept', exact: true }).click();
            for (const page of [host, peer]) {
                await expect
                    .poll(
                        async () => {
                            const state = await readPeerReadiness(page);
                            return [
                                state.connectionStatus,
                                state.peerCount,
                                state.workingProjectId,
                                state.rawProjectId,
                                state.durableOwnerId,
                            ];
                        },
                        { message: 'connected peers adopt the host project', timeout: 38_000 }
                    )
                    .toEqual([
                        'connected',
                        1,
                        hostBeforeJoin.workingProjectId,
                        hostBeforeJoin.workingProjectId,
                        hostBeforeJoin.workingProjectId,
                    ]);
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
            expect(placed.pcm?.maxError).toBe(0);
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
            expect(played.pcm?.maxError).toBe(0);
            expect(played.pcm?.digest).toBe(placed.pcm?.digest);
            expect(played.rawClips).toEqual(placed.rawClips);
            expect(played.projectedClips).toEqual(placed.projectedClips);

            await peer.getByTestId('transport-stop').click();
            const leavePanel = await openCollaboration(peer);
            await leavePanel.getByRole('button', { name: 'Leave session', exact: true }).click();
            await expect
                .poll(() => readPeerReadiness(peer), {
                    message: 'guest keeps the durable host project after leaving',
                    timeout: 38_000,
                })
                .toEqual({
                    connectionStatus: 'disconnected',
                    peerCount: 0,
                    workingProjectId: hostBeforeJoin.workingProjectId,
                    rawProjectId: hostBeforeJoin.workingProjectId,
                    durableOwnerId: hostBeforeJoin.workingProjectId,
                });
            const reopened = await peer.evaluate(
                async ({ entry, assetHash }) => {
                    const { collaboration }: HydrationEntry = await import(entry);
                    const transfer = collaboration.getAssetTransfer();
                    if (!transfer) {
                        throw new Error('Missing project asset transfer');
                    }
                    const result = await transfer.reopenDurableAsset(assetHash);
                    if (result.status !== 'opened') {
                        return result;
                    }
                    const digest = await crypto.subtle.digest('SHA-256', await result.blob.arrayBuffer());
                    return {
                        status: result.status,
                        hash: result.hash,
                        size: result.blob.size,
                        digest: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
                            ''
                        ),
                    };
                },
                { entry: HYDRATION_ENTRY, assetHash }
            );
            expect(reopened).toEqual({
                status: 'opened',
                hash: assetHash,
                size: FIXTURE_WAV.length,
                digest: assetDigest,
            });
        } finally {
            await hostContext.close();
            await peerContext.close();
        }
    });
});
