import { realpathSync } from 'node:fs';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { pianoRollTool } from './helpers/pianoRollToolbar';
import { expectNewMidiClip } from './helpers/timelineClips';

const ROOT = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
test.use({ viewport: { width: 1600, height: 1000 } });

async function paintVisibleC4(page: Page): Promise<void> {
    const piano = page.getByLabel('Piano roll editor');
    const viewport = piano.locator('xpath=ancestor::*[contains(@class,"overflow-auto")][1]');
    const c4 = viewport.getByText('C4', { exact: true });
    await expect(c4).toBeAttached();
    for (let attempt = 0; attempt < 8; attempt++) {
        const row = await c4.boundingBox();
        const bounds = await viewport.boundingBox();
        if (!row || !bounds) {
            throw new Error('Piano row or viewport has no bounds');
        }
        const center = row.y + row.height / 2;
        // The top of the viewport holds the ruler.
        if (center >= bounds.y + 18 && center <= bounds.y + bounds.height) {
            break;
        }
        const previous = await viewport.evaluate((element) => element.scrollTop);
        await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        await page.mouse.wheel(0, center > bounds.y + bounds.height ? 500 : -500);
        await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).not.toBe(previous);
    }
    const row = await c4.boundingBox();
    const bounds = await viewport.boundingBox();
    const canvas = await piano.boundingBox();
    if (!row || !bounds || !canvas) {
        throw new Error('Visible C4 geometry is unavailable');
    }
    const scrollLeft = await viewport.evaluate((element) => element.scrollLeft);
    const x = canvas.x + 40 - scrollLeft;
    const y = row.y + row.height / 2;
    expect(x).toBeGreaterThanOrEqual(bounds.x);
    expect(x).toBeLessThanOrEqual(bounds.x + bounds.width);
    expect(y).toBeGreaterThanOrEqual(bounds.y);
    expect(y).toBeLessThanOrEqual(bounds.y + bounds.height);
    await page.mouse.click(x, y);
    await expect(page.getByTestId('selected-clip-note-count')).toHaveText('1 note');
}

async function observePlayback(page: Page, endBeat: number) {
    return page.evaluate(
        async ({ entry, endBeat }) => {
            const { audio }: typeof import('./persistedHydrationEntry') = await import(entry);
            const analyser = audio.getMasterAnalyser();
            const data = new Float32Array(analyser.fftSize);
            const master = document.querySelector('[data-testid="channel-master"]');
            const hold = master?.querySelector('[title^="Peak "]');
            const leftMeter = master?.querySelector('[role="meter"][aria-label="Level meter, left"]');
            const rightMeter = master?.querySelector('[role="meter"][aria-label="Level meter, right"]');
            const playhead = document.querySelector('[data-testid="transport-playhead"]');
            const play = document.querySelector('[data-testid="transport-play"]');
            const outputMeters = document.querySelectorAll('[role="group"][aria-label="Output peak level"]');
            let out: Element | null = null;
            if (outputMeters.length === 1) {
                out = outputMeters[0].querySelector(':scope > div:first-child > span:last-child');
            }
            if (!master || !hold || !leftMeter || !rightMeter || !playhead || !play || !out) {
                throw new Error('Required live meter, cursor or output surface is missing');
            }
            const samples: {
                beat: number;
                playing: boolean;
                analyser: number;
                hold: string;
                left: number;
                right: number;
                out: string;
            }[] = [];
            const deadline = performance.now() + 20_000;
            return new Promise<typeof samples>((resolve, reject) => {
                const tick = (): void => {
                    const position = /^(\d+)\s*\.\s*(\d+)\s*\.\s*(\d+)$/.exec(playhead.textContent.trim());
                    if (!position) {
                        reject(new Error('Musical cursor is unavailable'));
                        return;
                    }
                    // This fixture proves 4/4 with no meter-map changes. PlayheadDisplay uses 480 display ticks.
                    const beat = (Number(position[1]) - 1) * 4 + Number(position[2]) - 1 + Number(position[3]) / 480;
                    analyser.getFloatTimeDomainData(data);
                    let peak = 0;
                    for (const sample of data) {
                        peak = Math.max(peak, Math.abs(sample));
                    }
                    const left = Number(leftMeter.getAttribute('aria-valuenow') ?? Number.NaN);
                    const right = Number(rightMeter.getAttribute('aria-valuenow') ?? Number.NaN);
                    if (!Number.isFinite(left) || !Number.isFinite(right)) {
                        reject(new Error('Mounted Master meters have no finite announced readings'));
                        return;
                    }
                    // The readout writes a true minus sign, which `Number` does not read.
                    const heldTitle = (hold.getAttribute('title') ?? '').replaceAll('−', '-');
                    samples.push({
                        beat,
                        playing: play.getAttribute('aria-label') === 'Pause',
                        analyser: peak,
                        hold: /^Peak ([+-]?\d+\.\d+) dB\. Click to reset$/.exec(heldTitle)?.[1] ?? '',
                        left,
                        right,
                        out: out.textContent.trim(),
                    });
                    if (beat > endBeat + 1) {
                        resolve(samples);
                    } else if (performance.now() > deadline) {
                        reject(new Error('Playback did not pass the authenticated clip interval'));
                    } else {
                        requestAnimationFrame(tick);
                    }
                };
                tick();
            });
        },
        { entry: ENTRY, endBeat }
    );
}

function assertLiveReadings(
    samples: Awaited<ReturnType<typeof observePlayback>>,
    startBeat: number,
    endBeat: number
): void {
    const inside = samples.filter((sample) => sample.playing && sample.beat >= startBeat && sample.beat < endBeat);
    expect(inside.length).toBeGreaterThan(0);
    expect(inside.some((sample) => sample.analyser > 0.01)).toBe(true);
    expect(inside.some((sample) => sample.left > -50)).toBe(true);
    expect(inside.some((sample) => sample.right > -50)).toBe(true);
    expect(
        samples.some(
            (sample) => sample.hold !== '' && Number.isFinite(Number(sample.hold)) && Number(sample.hold) > -50
        )
    ).toBe(true);
    expect(
        inside.some((sample) => {
            const match = /^([+−-]?\d+(?:\.\d+)?)\s*dB$/.exec(sample.out);
            return match !== null && Number(match[1].replaceAll('−', '-')) > -50;
        })
    ).toBe(true);
}

test('Mixer Master and Out show real in-clip C4 playback without consuming each other', async ({ page }) => {
    await setupWorkspace(page);
    await launch_new_project(page);
    const response = await page.request.get('/');
    expect(decodeURIComponent(response.headers()['x-sourdaw-root'] ?? '')).toBe(ROOT);
    const browser = page.getByRole('complementary', { name: 'Browser panel' });
    await browser.getByRole('tab', { name: 'Instruments', exact: true }).click();
    await browser.getByRole('button', { name: /^Fermenter/ }).click();
    await expect(page.getByRole('button', { name: 'Close Fermenter', exact: true })).toBeVisible({ timeout: 45_000 });
    await page.getByRole('button', { name: 'Close Fermenter', exact: true }).click();
    await browser.getByRole('tab', { name: 'Effects', exact: true }).click();
    await browser.getByRole('button', { name: /^Dynamics/ }).click();
    await browser.getByRole('button', { name: /^Crust/ }).click();
    await expect(page.getByRole('slider', { name: 'Push, input gain', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Close Crust', exact: true }).click();
    const trackName = await page
        .getByRole('grid', { name: 'Track list' })
        .getByRole('row')
        .first()
        .locator('[data-track-name]')
        .innerText();
    const timeline = page.getByLabel('Timeline editor surface');
    await expect(timeline).toBeVisible();
    await timeline.click({ button: 'right', position: { x: 80, y: 30 } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await expectNewMidiClip(page, trackName);
    await timeline.dblclick({ position: { x: 80, y: 30 } });
    await expect(page.getByLabel('Piano roll editor')).toBeVisible();
    await pianoRollTool(page, 'Paint').click();
    await paintVisibleC4(page);
    const music = await page.evaluate(async (entry) => {
        const { arrangement, midi, crdt }: typeof import('./persistedHydrationEntry') = await import(entry);
        const tracks = arrangement.trackStore.value?.tracks;
        const root = crdt.getCrdtDoc<{
            tracks: { tracks: NonNullable<typeof tracks> };
            midi: NonNullable<typeof midi.midiStore.value>;
            transport: { timeSignatureNumerator: number; timeSignatureDenominator: number };
            timeSignatureMap?: unknown;
        }>('root');
        const track = tracks?.find((track) => track.devices.some((device) => device.type === 'fermenter'));
        const clip = track?.clips.find((clip) => clip.type === 'midi');
        if (!track || !clip || !root) {
            throw new Error('The UI-created instrument/clip has no live project authority');
        }
        const meterMap = root.timeSignatureMap;
        let timeSignatureMapChanges: unknown[] = [];
        if (meterMap !== undefined) {
            if (
                typeof meterMap !== 'object' ||
                meterMap === null ||
                !('changes' in meterMap) ||
                !Array.isArray(meterMap.changes)
            ) {
                throw new Error('The raw meter-map shape is not the declared changes record');
            }
            timeSignatureMapChanges = meterMap.changes;
        }
        return {
            track,
            clip,
            notes: midi.midiStore.value?.notesByClipId[clip.id],
            rawTrack: root.tracks.tracks.find((row) => row.id === track.id),
            rawNotes: root.midi.notesByClipId[clip.id],
            transport: root.transport,
            timeSignatureMapPresent: meterMap !== undefined,
            timeSignatureMapChanges,
        };
    }, ENTRY);
    expect(music.rawTrack).toEqual(music.track);
    expect(music.rawNotes).toEqual(music.notes);
    expect(music.track.devices.map((device) => device.type)).toEqual(['fermenter', 'crust']);
    expect(music.clip.endBeat - music.clip.startBeat).toBe(4);
    expect(music.notes).toHaveLength(1);
    const note = music.notes?.[0];
    if (!note) {
        throw new Error('Painted note is unavailable');
    }
    expect(note.pitch).toBe(60);
    expect(note.startBeat).toBeGreaterThanOrEqual(0);
    expect(note.startBeat + note.duration).toBeLessThanOrEqual(4);
    expect(note.duration).toBeGreaterThan(0);
    expect(music.transport.timeSignatureNumerator).toBe(4);
    expect(music.transport.timeSignatureDenominator).toBe(4);
    expect(music.timeSignatureMapChanges).toEqual([]);
    await page.locator('#bottom-dock-tab-mixer').click();
    const mixer = page.getByRole('region', { name: 'Mixer panel', exact: true });
    await expect(mixer).toBeVisible();
    const master = mixer.getByTestId('channel-master');
    const hold = master.getByTitle(/^Peak /);
    const leftMeter = master.getByRole('meter', { name: 'Level meter, left', exact: true });
    const rightMeter = master.getByRole('meter', { name: 'Level meter, right', exact: true });
    await expect(hold).toBeVisible();
    await expect(leftMeter).toBeAttached();
    await expect(rightMeter).toBeAttached();
    await expect(page.getByTestId('transport-playhead')).toHaveText(/^\d+\.\d+\.\d{3}$/);
    await page.getByTestId('transport-play').click();
    const first = await observePlayback(page, music.clip.endBeat);
    assertLiveReadings(
        first,
        music.clip.startBeat + note.startBeat,
        music.clip.startBeat + note.startBeat + note.duration
    );
    await page.getByTestId('transport-stop').click();
    await expect(page.getByTestId('transport-playhead')).toHaveText(/^1\.1\.000$/);
    await expect(leftMeter).toHaveAttribute('aria-valuenow', '-60.0');
    await expect(rightMeter).toHaveAttribute('aria-valuenow', '-60.0');
    await expect(hold).toHaveAttribute('title', /^Peak [+−]?\d+\.\d+ dB\. Click to reset$/);
    await hold.click();
    await expect(hold).toHaveAttribute('title', 'Peak −∞ dB. Click to reset');
    await page.getByTestId('transport-play').click();
    const replay = await observePlayback(page, music.clip.endBeat);
    assertLiveReadings(
        replay,
        music.clip.startBeat + note.startBeat,
        music.clip.startBeat + note.startBeat + note.duration
    );
    await page.getByTestId('transport-stop').click();
    await expect(leftMeter).toHaveAttribute('aria-valuenow', '-60.0');
    await expect(rightMeter).toHaveAttribute('aria-valuenow', '-60.0');
    console.log('Shared meter evidence', JSON.stringify({ music, first, replay }));
});
