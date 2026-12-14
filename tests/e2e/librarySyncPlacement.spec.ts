import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { add_midi_track, launch_new_project, setupWorkspace } from './e2eUtils';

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

function fourBarWav(): Buffer {
    const quarterFrames = SAMPLE_RATE / 2;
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

async function chooseLibraryFolder(page: Page): Promise<void> {
    await page.evaluate(
        async ({ name, wav }) => {
            const root = await navigator.storage.getDirectory();
            const folder = await root.getDirectoryHandle('Sync placement samples', { create: true });
            const file = await folder.getFileHandle(`${name}.wav`, { create: true });
            const writer = await file.createWritable();
            await writer.write(Uint8Array.from(atob(wav), (character) => character.charCodeAt(0)));
            await writer.close();
            Object.defineProperty(window, 'showDirectoryPicker', {
                configurable: true,
                value: () => Promise.resolve(folder),
            });
        },
        { name: FIXTURE_NAME, wav: fourBarWav().toString('base64') }
    );
}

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

test('dragging a Sync Library row places the source beat span in one undoable edit', async ({ page }) => {
    await setupWorkspace(page);
    await launch_new_project(page);
    await add_midi_track(page);

    const tempoToggle = page.getByRole('button', { name: 'Toggle tempo map' });
    await tempoToggle.click();
    const tempo = page.getByRole('dialog', { name: 'Tempo map editor' });
    await tempo.getByRole('spinbutton', { name: 'New tempo change beat' }).fill('0');
    await tempo.getByRole('spinbutton', { name: 'New tempo change BPM' }).fill(String(PROJECT_BPM));
    await tempo.getByRole('button', { name: 'Add tempo change', exact: true }).click();
    await expect(tempo.getByRole('button', { name: `${PROJECT_BPM} BPM at beat 0. Click to edit.` })).toBeVisible();
    await tempoToggle.click();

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

    const before = await readPlacement(page);
    expect(before.rawClips).toEqual([]);
    await row.getByText(FIXTURE_NAME, { exact: true }).dragTo(timeline, {
        targetPosition: { x: dropX, y: bounds.height - 28 },
    });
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
