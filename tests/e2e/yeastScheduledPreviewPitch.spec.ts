import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const AUTHORED_NOTES = [
    { pitch: 60, velocity: 93, startBeat: 1, duration: 2 },
    { pitch: 67, velocity: 107, startBeat: 1, duration: 2 },
];

type Fixture = {
    trackId: string;
    clipId: string;
    deviceId: string;
};

async function readAuthoredState(page: Page, fixture: Fixture) {
    return page.evaluate(
        async ({ entryPath, fixture }) => {
            const { arrangement, crdt, midi }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const document = crdt.getCrdtDoc<{ midi?: NonNullable<typeof midi.midiStore.value> }>('root');
            const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === fixture.trackId);
            const clip = track?.clips.find((candidate) => candidate.id === fixture.clipId);
            if (!document?.midi || !clip) {
                throw new Error('The authored MIDI fixture is missing');
            }
            return {
                clip,
                rawNotes: document.midi.notesByClipId[fixture.clipId],
                projectedNotes: midi.midiStore.value?.notesByClipId[fixture.clipId],
            };
        },
        { entryPath: ENTRY, fixture }
    );
}

async function expectStoppedAtStart(page: Page): Promise<void> {
    await expect
        .poll(() =>
            page.evaluate(async (entryPath) => {
                const { transport }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                const state = transport.transportStore.value;
                return { isPlaying: state?.isPlaying, beat: state?.playheadPosition };
            }, ENTRY)
        )
        .toEqual({ isPlaying: false, beat: 0 });
}

test('Yeast Notes previews scheduled transposition and bypass replay', async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await setupWorkspace(page);
    await launch_new_project(page);
    await expect
        .poll(() =>
            page.evaluate(async (entryPath) => {
                const { project }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                const state = project.projectStore.value;
                return state?.initialized === true && !state.loading;
            }, ENTRY)
        )
        .toBe(true);

    await page.getByRole('button', { name: 'MIDI Keys & synths' }).click();
    const row = page.getByRole('grid', { name: 'Track list' }).getByRole('row').filter({ hasText: 'MIDI 1' }).first();
    await expect(row).toBeVisible();
    await row.click({ position: { x: 8, y: 8 } });
    const armId = await row.locator('[data-testid^="track-arm-"]').getAttribute('data-testid');
    if (!armId?.startsWith('track-arm-')) {
        throw new Error('The MIDI track has no observable identity');
    }
    const trackId = armId.slice('track-arm-'.length);

    const browser = page.getByRole('complementary', { name: 'Browser panel' });
    await browser.getByRole('tab', { name: 'Effects', exact: true }).click();
    await browser.getByRole('button', { name: 'MIDI Effects' }).click();
    await browser.getByRole('button', { name: /^Yeast MIDI FX/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Yeast', exact: true });
    await expect(dialog.getByRole('button', { name: 'Close Yeast', exact: true })).toBeVisible();

    const fixture = await page.evaluate(
        async ({ entryPath, trackId, notes }) => {
            const { arrangement, command, crdt }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
            const device = track?.devices.find((candidate) => candidate.type === 'yeast');
            if (!track || track.kind !== 'midi' || !device) {
                throw new Error('Yeast was not attached to the authored MIDI track');
            }
            const clipId = crypto.randomUUID();
            await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
            await command.executeAppAction({
                type: 'addClip',
                payload: {
                    id: clipId,
                    trackId,
                    name: 'Scheduled preview pitches',
                    type: 'midi',
                    startBeat: 0,
                    endBeat: 4,
                },
            });
            await command.executeAppAction({ type: 'addNotes', payload: { clipId, notes } });
            await command.executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 0, endBeat: 4 } });
            crdt.settlePendingProjectWritesAndCaptureRevision();
            return { trackId, clipId, deviceId: device.id };
        },
        { entryPath: ENTRY, trackId, notes: AUTHORED_NOTES }
    );
    const authored = await readAuthoredState(page, fixture);
    expect(authored.clip).toMatchObject({ type: 'midi', startBeat: 0, endBeat: 4 });
    expect(authored.projectedNotes).toHaveLength(2);
    expect(authored.projectedNotes).toEqual(AUTHORED_NOTES.map((note) => expect.objectContaining(note)));
    expect(authored.rawNotes).toEqual(authored.projectedNotes);

    await dialog.getByRole('button', { name: 'Rack', exact: true }).click();
    await dialog.getByRole('button', { name: '+ Transposer', exact: true }).click();
    const enabled = dialog.getByRole('button', { name: 'Transposer enabled', exact: true });
    await expect(enabled).toHaveAttribute('aria-pressed', 'true');
    const processorId = await page.evaluate(
        async ({ entryPath, deviceId }) => {
            const { command, yeast }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const processor = yeast
                .readYeastRack(deviceId)
                .processors.find((candidate) => candidate.type === 'transposer');
            if (!processor) {
                throw new Error('The rack has no Transposer');
            }
            for (const [paramId, value] of Object.entries({ semitones: 12, octaves: 0, random_range: 0 })) {
                await command.executeAppAction({
                    type: 'setYeastProcessorParam',
                    payload: { deviceId, processorId: processor.id, paramId, value },
                });
            }
            return processor.id;
        },
        { entryPath: ENTRY, deviceId: fixture.deviceId }
    );
    await expect
        .poll(() =>
            page.evaluate(
                async ({ entryPath, deviceId, processorId }) => {
                    const { yeast }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                    return yeast.readYeastRack(deviceId).processors.find((candidate) => candidate.id === processorId)
                        ?.params;
                },
                { entryPath: ENTRY, deviceId: fixture.deviceId, processorId }
            )
        )
        .toMatchObject({ semitones: 12, octaves: 0, random_range: 0 });

    await expect
        .poll(() =>
            page.evaluate(async (entryPath) => {
                const { transport }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                const state = transport.transportStore.value;
                return { startBeat: state?.loopStart, endBeat: state?.loopEnd, isLooping: state?.isLooping };
            }, ENTRY)
        )
        .toEqual({ startBeat: 0, endBeat: 4, isLooping: false });
    await page.getByTestId('transport-loop').click();
    await expect(page.getByTestId('transport-loop')).toHaveAttribute('aria-pressed', 'true');
    await dialog.getByRole('button', { name: 'Notes', exact: true }).click();
    const preview = dialog.getByRole('region', { name: 'Scheduled event preview', exact: true });
    const canvas = preview.getByRole('img');
    await expect(preview).toBeVisible();
    await expect(canvas).toHaveAccessibleName('0 upcoming events');
    await page.getByTestId('transport-play').click();
    let transposedSummary: string | null = null;
    await expect
        .poll(
            async () => {
                transposedSummary = await canvas.getAttribute('aria-label');
                return transposedSummary;
            },
            { timeout: 15_000 }
        )
        .toMatch(/pitches 72 to 79(?:;|$)/);
    expect(await readAuthoredState(page, fixture)).toEqual(authored);

    await page.getByTestId('transport-stop').click();
    await expectStoppedAtStart(page);
    await expect(canvas).toHaveAccessibleName('0 upcoming events');
    await dialog.getByRole('button', { name: 'Rack', exact: true }).click();
    await enabled.click();
    await expect(enabled).toHaveAttribute('aria-pressed', 'false');
    await dialog.getByRole('button', { name: 'Notes', exact: true }).click();
    await expect(canvas).toHaveAccessibleName('0 upcoming events');
    await page.getByTestId('transport-play').click();
    let bypassedSummary: string | null = null;
    await expect
        .poll(
            async () => {
                bypassedSummary = await canvas.getAttribute('aria-label');
                return bypassedSummary;
            },
            { timeout: 15_000 }
        )
        .toMatch(/pitches 60 to 67(?:;|$)/);
    expect(await readAuthoredState(page, fixture)).toEqual(authored);

    await page.getByTestId('transport-stop').click();
    await expectStoppedAtStart(page);
    await expect(canvas).toHaveAccessibleName('0 upcoming events');
    await info.attach('yeast-scheduled-preview-pitch-evidence', {
        body: Buffer.from(
            JSON.stringify({ fixture, processorId, transposedSummary, bypassedSummary, authored }, null, 2)
        ),
        contentType: 'application/json',
    });
});
