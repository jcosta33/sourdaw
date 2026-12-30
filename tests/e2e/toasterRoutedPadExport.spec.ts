import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

async function prepareHit(page: Page, routed: boolean) {
    await open_browser_instrument({ page, instrument: 'Toaster' });
    const load = page.getByRole('button', { name: 'Load kit Minimal Rye', exact: true });
    await load.click();
    await expect(load).toHaveAttribute('aria-pressed', 'true');

    return page.evaluate(
        async ({ entry, routed }) => {
            const { arrangement, command, crdt }: typeof import('./persistedHydrationEntry') = await import(entry);
            const tracks = arrangement.trackStore.value?.tracks ?? [];
            const host = tracks.find((track) => track.devices.some((device) => device.type === 'toaster'));
            const device = host?.devices.find((candidate) => candidate.type === 'toaster');
            const children = tracks.filter((track) => track.parentId === host?.id);
            if (!host || !device || children.length !== 16 || tracks.some((track) => track.soloed)) {
                throw new Error('Expected a Toaster with sixteen pad tracks');
            }
            const state = crdt
                .getCrdtDoc<{ tracks: NonNullable<typeof arrangement.trackStore.value> }>('root')
                ?.tracks.tracks.find((track) => track.id === host.id)
                ?.devices.find((candidate) => candidate.id === device.id)?.deviceState;
            const kit = state?.data.kit;
            if (!state || !kit || typeof kit !== 'object' || Array.isArray(kit) || !Array.isArray(kit.pads)) {
                throw new Error('Expected a committed kit');
            }
            const pad = kit.pads[0];
            if (!pad || typeof pad !== 'object' || Array.isArray(pad)) {
                throw new Error('Expected the first pad');
            }
            const pads = kit.pads.slice();
            pads[0] = {
                ...pad,
                engineType: 'kick-808',
                engineParams: {},
                volume: 0.7,
                pan: 0,
                muted: false,
                soloed: false,
                sendReverb: 0,
                sendDelay: 0,
            };
            let witnessDeviceId = device.id;
            let trackId = children[0].id;
            if (!routed) {
                trackId = crypto.randomUUID();
                witnessDeviceId = crypto.randomUUID();
                await command.executeAppAction({
                    type: 'addTrack',
                    payload: { id: trackId, name: 'Direct Toaster', kind: 'midi', withoutDefaultDevice: true },
                });
                await command.executeAppAction({
                    type: 'addDevice',
                    payload: { trackId, deviceId: witnessDeviceId, deviceType: 'toaster' },
                });
            }
            await command.executeAppAction({
                type: 'setDeviceState',
                payload: {
                    deviceId: witnessDeviceId,
                    state: { ...state, data: { ...state.data, kit: { ...kit, pads, reverbMix: 0, delayMix: 0 } } },
                },
            });

            if (!routed) {
                for (const child of children) {
                    await command.executeAppAction({ type: 'removeTrack', payload: { trackId: child.id } });
                }
                await command.executeAppAction({ type: 'removeTrack', payload: { trackId: host.id } });
            }
            const firstChild = children[0];
            if (routed) {
                await command.executeAppAction({
                    type: 'setTrackGain',
                    payload: { trackId, gain: 1, expectedGain: firstChild.gain },
                });
            }
            const clipId = crypto.randomUUID();
            await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
            await command.executeAppAction({
                type: 'addClip',
                payload: { id: clipId, trackId, name: 'Synthetic kick', startBeat: 0, endBeat: 4, type: 'midi' },
            });
            await command.executeAppAction({
                type: 'addNotes',
                payload: { clipId, notes: [{ pitch: 36, velocity: 100, startBeat: 0.5, duration: 0.125 }] },
            });
            crdt.settlePendingProjectWritesAndCaptureRevision();
            const current = arrangement.trackStore.value?.tracks ?? [];
            const child = current.find((track) => track.id === trackId);
            if (!child || child.soloed || child.muted || (routed && child.outputId !== host.id)) {
                throw new Error('The witness track must be audible and routed to its host');
            }
            if (routed && child.gain !== 1) {
                throw new Error('The routed pad must be at unity');
            }
            return { trackId, hostId: host.id };
        },
        { entry: ENTRY, routed }
    );
}

async function exportWav(page: Page, path: string) {
    const capture = await installFilePickerCapture(page, path);
    try {
        const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
        await page.keyboard.press(`${modifier}+Shift+E`);
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        await expect(dialog.getByRole('radio', { name: 'Whole project' })).toBeChecked();
        await dialog.getByRole('button', { name: '44.1k', exact: true }).click();
        await dialog.getByRole('button', { name: '32-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        await dialog.getByLabel('Auto-detect').setChecked(false);
        await dialog.getByLabel('Tail seconds').fill('0');
        await dialog.getByRole('button', { name: 'Export mixdown' }).click();
        const complete = dialog.getByText(/Export complete/);
        const failed = dialog.getByText(/Export failed/);
        await expect
            .poll(async () => (await complete.isVisible()) || (await failed.isVisible()), { timeout: 300_000 })
            .toBe(true);
        await expect(failed).toBeHidden();
        await expect(complete).toBeVisible();
        await capture.waitForClose();
        await dialog.getByRole('button', { name: 'Close' }).first().click();
        await expect(dialog).toBeHidden();
    } finally {
        await capture.dispose();
    }
    const bytes = await readFile(path);
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
    let offset = 12;
    let format = 0;
    let channels = 0;
    let rate = 0;
    let bits = 0;
    while (offset + 8 <= bytes.length) {
        const name = bytes.toString('ascii', offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);
        const start = offset + 8;
        if (name === 'fmt ') {
            format = bytes.readUInt16LE(start);
            channels = bytes.readUInt16LE(start + 2);
            rate = bytes.readUInt32LE(start + 4);
            bits = bytes.readUInt16LE(start + 14);
        }
        if (name === 'data') {
            expect({ format, channels, rate, bits }).toEqual({ format: 3, channels: 2, rate: 44_100, bits: 32 });
            expect(size).toBeGreaterThan(0);
            expect(start + size).toBeLessThanOrEqual(bytes.length);
            let energy = 0;
            for (let index = start; index < start + size; index += 4) {
                energy += bytes.readFloatLE(index) ** 2;
            }
            return Math.sqrt(energy / (size / 4));
        }
        offset = start + size + (size % 2);
    }
    throw new Error('Exported WAV has no PCM data');
}

test('direct and routed Toaster pad mixdowns preserve dry level and child attenuation', async ({ page }, testInfo) => {
    test.setTimeout(1_200_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await prepareHit(page, false);
    const directLevel = await exportWav(page, testInfo.outputPath('direct.wav'));

    await launch_new_project(page);
    const routed = await prepareHit(page, true);
    expect(routed.trackId).not.toBe(routed.hostId);
    const unityLevel = await exportWav(page, testInfo.outputPath('routed-unity.wav'));
    const attenuation = 0.25;
    await page.evaluate(
        async ({ entry, trackId, gain }) => {
            const { arrangement, command, crdt }: typeof import('./persistedHydrationEntry') = await import(entry);
            const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
            if (!track) {
                throw new Error('Missing routed pad track');
            }
            await command.executeAppAction({
                type: 'setTrackGain',
                payload: { trackId, gain, expectedGain: track.gain },
            });
            crdt.settlePendingProjectWritesAndCaptureRevision();
            if (arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId)?.gain !== gain) {
                throw new Error('Routed pad gain was not committed');
            }
        },
        { entry: ENTRY, trackId: routed.trackId, gain: attenuation }
    );
    const attenuatedLevel = await exportWav(page, testInfo.outputPath('routed-attenuated.wav'));
    expect(directLevel).toBeGreaterThan(0.0001);
    expect(unityLevel).toBeGreaterThan(0.0001);
    expect(unityLevel / directLevel).toBeCloseTo(1, 2);
    expect(attenuatedLevel / unityLevel).toBeCloseTo(attenuation, 2);
});
