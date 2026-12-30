import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { readWav, writeWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, open_timeline_clips, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const SAMPLE_RATE = 48_000;
const FRAME_COUNT = SAMPLE_RATE * 8;
const WINDOWS = {
    selected: [12_000, 36_000],
    sibling: [156_000, 180_000],
    unrelated: [300_000, 348_000],
} as const;
const SIGNAL_FLOOR = 0.0001;
// Float export has no dither; this is 60 dB below the minimum admitted signal.
const QUIET_CEILING = 0.0000001;
const WAVEFORM_TOLERANCE = 0.000002;

async function importUnrelatedSource(page: Page): Promise<void> {
    const samples = new Float32Array(FRAME_COUNT);
    for (let frame = SAMPLE_RATE * 6; frame < SAMPLE_RATE * 7.5; frame += 1) {
        samples[frame] = 0.15 * Math.sin((2 * Math.PI * 750 * frame) / SAMPLE_RATE);
    }
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    const palette = page.getByTestId('command-palette-input');
    await palette.fill('Add Audio Track');
    await page.getByRole('option', { name: 'Add Audio Track', exact: true }).click();
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(1);
    await tracks.getByRole('row').first().click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({
        name: 'unrelated-solo-witness.wav',
        mimeType: 'audio/wav',
        buffer: Buffer.from(writeWav({ sampleRate: SAMPLE_RATE, channels: [samples, samples], format: 'pcm16' })),
    });
    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option')).toHaveCount(1);
    await expect(
        clips.getByRole('option', {
            name: 'unrelated-solo-witness, Audio 1, audio clip, start beat 0, end beat 16',
            exact: true,
        })
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(clips).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(0);
}

async function prepareToasterRoute(page: Page) {
    await open_browser_instrument({ page, instrument: 'Toaster' });
    const load = page.getByRole('button', { name: 'Load kit Minimal Rye', exact: true });
    await load.click();
    await expect(load).toHaveAttribute('aria-pressed', 'true');

    const fixture = await page.evaluate(async (entry) => {
        const { arrangement, command, crdt }: typeof import('./persistedHydrationEntry') = await import(entry);
        const tracks = arrangement.trackStore.value?.tracks ?? [];
        const host = tracks.find((track) => track.devices.some((device) => device.type === 'toaster'));
        const device = host?.devices.find((candidate) => candidate.type === 'toaster');
        const children = tracks.filter((track) => track.parentId === host?.id);
        const unrelated = tracks.find((track) => track.name === 'Audio 1');
        if (!host || host.kind !== 'folder' || !device || children.length !== 16 || !unrelated) {
            throw new Error('Expected the real Toaster folder, sixteen pad tracks and imported audio');
        }
        const hasActiveTrackSwitch = tracks.some((track) => track.soloed || track.muted);
        if (hasActiveTrackSwitch || arrangement.soloModeStore.value?.soloMode !== 'sip') {
            throw new Error('The fixture must begin unmuted and unsoloed in solo-in-place mode');
        }
        const state = crdt
            .getCrdtDoc<{ tracks: NonNullable<typeof arrangement.trackStore.value> }>('root')
            ?.tracks.tracks.find((track) => track.id === host.id)
            ?.devices.find((candidate) => candidate.id === device.id)?.deviceState;
        const kit = state?.data.kit;
        if (!state || !kit || typeof kit !== 'object' || Array.isArray(kit) || !Array.isArray(kit.pads)) {
            throw new Error('Expected a committed Toaster kit');
        }
        const pads = kit.pads.map((pad, index) => {
            if (!pad || typeof pad !== 'object' || Array.isArray(pad)) {
                throw new Error('Expected a saved pad');
            }
            return {
                ...pad,
                engineType: 'kick-808',
                engineParams: {},
                midiNote: 36 + index,
                tune: index === 0 ? -7 : 7,
                decay: 0,
                volume: index === 0 ? 0.7 : 0.4,
                pan: 0,
                muted: false,
                soloed: false,
                chokeGroup: 0,
                sendReverb: 0,
                sendDelay: 0,
            };
        });
        await command.executeAppAction({
            type: 'setDeviceState',
            payload: {
                deviceId: device.id,
                state: { ...state, data: { ...state.data, kit: { ...kit, pads, reverbMix: 0, delayMix: 0 } } },
            },
        });
        await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await command.executeAppAction({ type: 'setMasterGain', payload: { gain: 1 } });
        const busId = crypto.randomUUID();
        await command.executeAppAction({ type: 'createBus', payload: { busId, name: 'Solo witness bus' } });
        await command.executeAppAction({
            type: 'setTrackOutput',
            payload: { trackId: host.id, outputId: busId, expectedOutputId: host.outputId },
        });
        for (const track of [host, ...children, unrelated]) {
            await command.executeAppAction({
                type: 'setTrackGain',
                payload: { trackId: track.id, gain: 1, expectedGain: track.gain },
            });
        }
        for (const [index, startBeat] of [0.5, 6.5].entries()) {
            const clipId = crypto.randomUUID();
            await command.executeAppAction({
                type: 'addClip',
                payload: {
                    id: clipId,
                    trackId: children[index].id,
                    name: `Synthetic pad ${index}`,
                    startBeat: 0,
                    endBeat: 16,
                    type: 'midi',
                },
            });
            await command.executeAppAction({
                type: 'addNotes',
                payload: { clipId, notes: [{ pitch: 36 + index, velocity: 100, startBeat, duration: 0.125 }] },
            });
        }
        crdt.settlePendingProjectWritesAndCaptureRevision();
        const current = arrangement.trackStore.value?.tracks ?? [];
        const bus = current.find((track) => track.id === busId);
        const folder = current.find((track) => track.id === host.id);
        const source = current.find((track) => track.id === unrelated.id);
        if (
            !bus ||
            bus.kind !== 'bus' ||
            bus.outputId !== 'master' ||
            folder?.outputId !== busId ||
            source?.outputId !== 'master' ||
            current.filter((track) => track.kind === 'bus').length !== 1 ||
            children.some((child) => current.find((track) => track.id === child.id)?.outputId !== host.id) ||
            current.some((track) => track.sends.some((send) => send.level !== 0))
        ) {
            throw new Error('Expected pad -> Toaster folder -> sole bus -> Master, unrelated -> Master, with no sends');
        }
        return { selectedId: children[0].id, selectedName: children[0].name, hostId: host.id, busId };
    }, ENTRY);
    await page.getByRole('button', { name: 'Close Toaster', exact: true }).click();
    return fixture;
}

async function setBusFader(page: Page, slider: Locator, value: '0 dB' | '-∞'): Promise<void> {
    await slider.locator('[data-role="fader-cap"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Enter Value', exact: true }).click();
    const prompt = page.getByRole('dialog', { name: 'Enter Track Gain', exact: true });
    await prompt.getByRole('textbox', { name: 'Enter Track Gain', exact: true }).fill(value);
    await prompt.getByRole('button', { name: 'Set Gain', exact: true }).click();
    await expect(prompt).toBeHidden();
    await expect(slider).toHaveAttribute('aria-valuenow', value === '-∞' ? '0' : '1');
}

async function exportWav(page: Page, path: string) {
    const capture = await installFilePickerCapture(page, path);
    try {
        const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
        await page.keyboard.press(`${modifier}+Shift+E`);
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        await dialog.getByRole('radio', { name: 'Whole project', exact: true }).check();
        await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('button', { name: '32-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        await dialog.getByLabel('Auto-detect', { exact: true }).setChecked(false);
        await dialog.getByLabel('Tail seconds', { exact: true }).fill('0');
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
        const complete = dialog.getByText('Export complete.', { exact: true });
        const failed = dialog.getByText('Export failed.', { exact: true });
        await expect
            .poll(async () => (await complete.isVisible()) || (await failed.isVisible()), { timeout: 300_000 })
            .toBe(true);
        await expect(failed).toBeHidden();
        await expect(complete).toBeVisible();
        await capture.waitForClose();
        capture.assertHealthy();
        expect(capture.closeCount()).toBe(1);
        expect(capture.abortCount()).toBe(0);
        expect(capture.bytesWritten()).toBeGreaterThan(0);
        await expect(dialog).toBeHidden({ timeout: 15_000 });
    } finally {
        await capture.dispose();
    }
    const bytes = await readFile(path);
    const wav = readWav(bytes);
    expect(bytes.toString('ascii', 12, 16)).toBe('fmt ');
    expect(bytes.readUInt16LE(20), 'WAV encoding is IEEE float').toBe(3);
    expect(bytes.readUInt16LE(34), 'WAV samples are 32-bit').toBe(32);
    expect(wav.sampleRate).toBe(SAMPLE_RATE);
    expect(wav.length).toBe(FRAME_COUNT);
    expect(wav.channels).toHaveLength(2);
    for (const channel of wav.channels) {
        expect(channel).toHaveLength(FRAME_COUNT);
        if (!channel.every(Number.isFinite)) {
            throw new Error('Export contains a non-finite PCM sample');
        }
    }
    return wav;
}

function windowRms(wav: ReturnType<typeof readWav>, [start, end]: readonly [number, number]): number {
    let energy = 0;
    for (const channel of wav.channels) {
        for (let frame = start; frame < end; frame += 1) {
            energy += channel[frame] ** 2;
        }
    }
    return Math.sqrt(energy / ((end - start) * wav.channels.length));
}

function waveformError(
    a: ReturnType<typeof readWav>,
    b: ReturnType<typeof readWav>,
    [start, end]: readonly [number, number]
): number {
    let maximum = 0;
    for (const [index, channel] of a.channels.entries()) {
        for (let frame = start; frame < end; frame += 1) {
            maximum = Math.max(maximum, Math.abs(channel[frame] - b.channels[index][frame]));
        }
    }
    return maximum;
}

test('soloed Toaster pad stays audible through its folder and bus', async ({ page }, testInfo) => {
    test.setTimeout(1_800_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await importUnrelatedSource(page);
    const fixture = await prepareToasterRoute(page);
    const dock = page.getByRole('button', { name: 'Toggle bottom dock', exact: true });
    if ((await dock.getAttribute('aria-pressed')) !== 'true') {
        await dock.click();
    }
    await page.getByRole('tablist', { name: 'Bottom dock' }).getByRole('tab', { name: 'Mixer', exact: true }).click();
    const mixer = page.getByRole('region', { name: 'Mixer panel' });
    const bus = mixer.getByRole('row', { name: 'Solo witness bus channel', exact: true });
    const busGain = bus.getByRole('slider', { name: 'Solo witness bus gain', exact: true });
    await setBusFader(page, busGain, '0 dB');
    const solo = page.getByTestId(`track-solo-${fixture.selectedId}`);
    await expect(solo).toHaveAttribute('aria-label', `Solo ${fixture.selectedName}`);
    const evidence: Record<string, unknown> = { fixture, sampleRate: SAMPLE_RATE, windows: WINDOWS };
    try {
        const baseline = await exportWav(page, testInfo.outputPath('baseline.wav'));
        const baselineLevels = {
            selected: windowRms(baseline, WINDOWS.selected),
            sibling: windowRms(baseline, WINDOWS.sibling),
            unrelated: windowRms(baseline, WINDOWS.unrelated),
        };
        evidence.baseline = baselineLevels;
        for (const [name, level] of Object.entries(baselineLevels)) {
            expect(level, `baseline ${name} signal`).toBeGreaterThan(SIGNAL_FLOOR);
        }

        await solo.click();
        await expect(solo).toHaveAttribute('aria-label', `Unsolo ${fixture.selectedName}`);
        const selected = await exportWav(page, testInfo.outputPath('solo.wav'));
        const selectedError = waveformError(selected, baseline, WINDOWS.selected);
        const soloLevels = {
            selected: windowRms(selected, WINDOWS.selected),
            sibling: windowRms(selected, WINDOWS.sibling),
            unrelated: windowRms(selected, WINDOWS.unrelated),
        };
        evidence.solo = { ...soloLevels, selectedError };
        expect(soloLevels.selected, 'solo retains selected pad').toBeGreaterThan(SIGNAL_FLOOR);
        expect(selectedError, 'solo preserves selected-pad waveform').toBeLessThanOrEqual(WAVEFORM_TOLERANCE);
        expect(soloLevels.sibling, 'solo excludes the sibling pad').toBeLessThanOrEqual(QUIET_CEILING);
        expect(soloLevels.unrelated, 'solo excludes unrelated Master audio').toBeLessThanOrEqual(QUIET_CEILING);

        await setBusFader(page, busGain, '-∞');
        const closed = await exportWav(page, testInfo.outputPath('solo-bus-closed.wav'));
        const closedLevel = windowRms(closed, [0, FRAME_COUNT]);
        evidence.closed = closedLevel;
        expect(closedLevel, 'sole bus closure silences the entire solo mix').toBeLessThanOrEqual(QUIET_CEILING);

        await setBusFader(page, busGain, '0 dB');
        const reopened = await exportWav(page, testInfo.outputPath('solo-bus-reopened.wav'));
        const reopenedError = waveformError(reopened, selected, [0, FRAME_COUNT]);
        const reopenedLevel = windowRms(reopened, WINDOWS.selected);
        evidence.reopened = { signal: reopenedLevel, maximumError: reopenedError };
        expect(reopenedLevel).toBeGreaterThan(SIGNAL_FLOOR);
        expect(reopenedError, 'reopening the same bus restores the complete solo waveform').toBeLessThanOrEqual(
            WAVEFORM_TOLERANCE
        );

        await solo.click();
        await expect(solo).toHaveAttribute('aria-label', `Solo ${fixture.selectedName}`);
        const restored = await exportWav(page, testInfo.outputPath('solo-cleared.wav'));
        const restoredError = waveformError(restored, baseline, [0, FRAME_COUNT]);
        evidence.restored = { maximumError: restoredError };
        expect(restoredError, 'clearing solo restores the complete baseline waveform').toBeLessThanOrEqual(
            WAVEFORM_TOLERANCE
        );
        for (const [name, window] of Object.entries(WINDOWS)) {
            expect(windowRms(restored, window), `restored ${name} signal`).toBeGreaterThan(SIGNAL_FLOOR);
        }
    } finally {
        await testInfo.attach('toaster-solo-bus-pcm', {
            body: Buffer.from(JSON.stringify(evidence, null, 2)),
            contentType: 'application/json',
        });
    }
});
