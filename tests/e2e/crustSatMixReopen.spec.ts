import { readFile } from 'node:fs/promises';
import { platform } from 'node:process';

import { buildSineWav } from './audioClipFixture';
import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const SAMPLE_RATE = 48_000;
const MODIFIER = platform === 'darwin' ? 'Meta' : 'Control';

function readStereoPcm24(bytes: Buffer): number[][] {
    if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error('Expected a WAV export');
    }
    let formatSeen = false;
    let data: { offset: number; size: number } | undefined;
    for (let cursor = 12; cursor + 8 <= bytes.length;) {
        const id = bytes.toString('ascii', cursor, cursor + 4);
        const size = bytes.readUInt32LE(cursor + 4);
        const offset = cursor + 8;
        if (offset + size > bytes.length) {
            throw new Error('Truncated WAV chunk');
        }
        if (id === 'fmt ') {
            formatSeen =
                bytes.readUInt16LE(offset) === 1 &&
                bytes.readUInt16LE(offset + 2) === 2 &&
                bytes.readUInt32LE(offset + 4) === SAMPLE_RATE &&
                bytes.readUInt16LE(offset + 14) === 24;
        }
        if (id === 'data') {
            data = { offset, size };
        }
        cursor = offset + size + (size % 2);
    }
    if (!formatSeen || !data || data.size === 0 || data.size % 6 !== 0) {
        throw new Error('Expected stereo 48 kHz PCM24');
    }
    const channels: number[][] = [[], []];
    for (let frame = 0; frame < data.size / 6; frame++) {
        for (let channel = 0; channel < 2; channel++) {
            channels[channel].push(bytes.readIntLE(data.offset + frame * 6 + channel * 3, 3) / 0x800000);
        }
    }
    return channels;
}

function windowRms(a: number[][], startBeat: number, endBeat: number, b?: number[][]): number {
    const start = Math.round((startBeat * SAMPLE_RATE) / 2);
    const end = Math.round((endBeat * SAMPLE_RATE) / 2);
    let energy = 0;
    for (let channel = 0; channel < 2; channel++) {
        for (let frame = start; frame < end; frame++) {
            const sample = a[channel][frame] - (b?.[channel][frame] ?? 0);
            if (!Number.isFinite(sample)) {
                throw new TypeError('Non-finite or missing export sample');
            }
            energy += sample * sample;
        }
    }
    return Math.sqrt(energy / (2 * (end - start)));
}

test('Crust Sat Mix automation survives durable reopen in the exported WAV', async ({ page }, testInfo) => {
    test.setTimeout(360_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await chooseProjectDirectory(page);

    // Import an actual generated WAV through the same public importer used by the UI.
    const tone = buildSineWav(4);
    for (let offset = 44; offset < tone.length; offset += 2) {
        tone.writeInt16LE(Math.round(tone.readInt16LE(offset) / 4), offset);
    }
    const seed = await page.evaluate(async (encoded) => {
        const [{ importAudioFile }, { executeAppAction }] = await Promise.all([
            import('/src/modules/Arrangement/useCases/index.ts'),
            import('/src/modules/Command/useCases/index.ts'),
        ]);
        await executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
        const result = await importAudioFile(new File([bytes], 'crust-tone.wav', { type: 'audio/wav' }), {
            shouldContinue: () => true,
        });
        if (result !== 'completed') {
            throw new Error('WAV import failed');
        }
        const { trackStore } = await import('/src/modules/Arrangement/stores/index.ts');
        const track = trackStore.value?.tracks.find((item) => item.clips.length > 0);
        if (!track || !track.clips[0]?.audioBufferId) {
            throw new Error('Imported audio clip is missing');
        }
        const deviceId = crypto.randomUUID();
        await executeAppAction({ type: 'addDevice', payload: { trackId: track.id, deviceId, deviceType: 'crust' } });
        const parameters = { oversampling: 1, satEnabled: 1, satDrive: 18, satMix: 0, truePeak: 0 };
        for (const [paramId, value] of Object.entries(parameters)) {
            await executeAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId, paramId, value, automationRecordingPolicy: 'suppressed' },
            });
        }
        return { trackId: track.id, deviceId, bufferId: track.clips[0].audioBufferId };
    }, tone.toString('base64'));

    async function exportWav(label: string): Promise<number[][]> {
        const capture = await installFilePickerCapture(page, testInfo.outputPath(`${label}.wav`));
        try {
            await page.keyboard.press(`${MODIFIER}+Shift+E`);
            const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
            await expect(dialog).toBeVisible();
            const wav = dialog.getByTestId('export-format-wav');
            if ((await wav.getAttribute('aria-checked')) !== 'true') {
                await wav.click();
            }
            await expect(wav).toHaveAttribute('aria-checked', 'true');
            await expect(dialog.getByRole('checkbox', { name: 'MP3 Lossy crust', exact: true })).toHaveAttribute(
                'aria-checked',
                'false'
            );
            await expect(dialog.getByRole('checkbox', { name: /FLAC/i })).toHaveAttribute('aria-checked', 'false');
            await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
            await dialog.getByRole('button', { name: '24-bit', exact: true }).click();
            await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
            await dialog.getByRole('button', { name: 'Off', exact: true }).click();
            await dialog.getByLabel('Auto-detect').setChecked(false);
            await dialog.getByLabel('Tail seconds').fill('0');
            await expect(dialog.getByLabel('Tail seconds')).toHaveValue('0');
            await expect(dialog.getByRole('radio', { name: 'Whole project' })).toBeChecked();
            await dialog.getByRole('button', { name: 'Export mixdown' }).click();
            const completion = dialog.getByText(/Export complete/);
            const refusal = dialog.getByText(/Export failed/);
            await expect
                .poll(async () => (await completion.isVisible()) || (await refusal.isVisible()), {
                    timeout: 300_000,
                })
                .toBe(true);
            await expect(refusal).toBeHidden();
            await expect(completion).toBeVisible();
            await capture.waitForClose();
            expect(capture.bytesWritten()).toBeGreaterThan(0);
            expect(capture.abortCount()).toBe(0);
            const pcm = readStereoPcm24(await readFile(capture.path));
            expect(pcm[0].length).toBe(SAMPLE_RATE * 4);
            await dialog.getByRole('button', { name: 'Close' }).first().click();
            await expect(dialog).toBeHidden();
            return pcm;
        } finally {
            await capture.dispose();
        }
    }

    async function setMix(value: number): Promise<void> {
        await page.evaluate(
            async ({ deviceId, value }) => {
                const { executeAppAction } = await import('/src/modules/Command/useCases/index.ts');
                await executeAppAction({
                    type: 'setDeviceParameter',
                    payload: { deviceId, paramId: 'satMix', value, automationRecordingPolicy: 'suppressed' },
                });
            },
            { deviceId: seed.deviceId, value }
        );
    }

    async function sourceWitness() {
        return page.evaluate(async (trackId) => {
            const [{ trackStore }, { audioBufferCache }] = await Promise.all([
                import('/src/modules/Arrangement/stores/index.ts'),
                import('/src/modules/AudioEngine/stores/index.ts'),
            ]);
            const clip = trackStore.value?.tracks.find((track) => track.id === trackId)?.clips[0];
            const buffer = clip?.audioBufferId && audioBufferCache.get(clip.audioBufferId);
            if (!buffer) {
                throw new Error('The imported source PCM is not available');
            }
            const samples = buffer.getChannelData(0);
            const digest = await crypto.subtle.digest('SHA-256', new Float32Array(samples).buffer);
            return {
                sampleRate: buffer.sampleRate,
                length: buffer.length,
                channels: buffer.numberOfChannels,
                digest: Array.from(new Uint8Array(digest)),
            };
        }, seed.trackId);
    }

    const source = await sourceWitness();
    const dry = await exportWav('dry');
    await setMix(100);
    const wet = await exportWav('wet');
    await setMix(0);

    const points = [
        { beat: 0, value: 0, curve: 'linear' as const, tension: 0 },
        { beat: 1, value: 0, curve: 'linear' as const, tension: 0 },
        { beat: 2, value: 100, curve: 'linear' as const, tension: 0 },
        { beat: 4, value: 100, curve: 'linear' as const, tension: 0 },
        { beat: 5, value: 0, curve: 'linear' as const, tension: 0 },
        { beat: 6, value: 0, curve: 'linear' as const, tension: 0 },
    ];
    const authored = await page.evaluate(
        async ({ trackId, deviceId, points }) => {
            const [{ executeAppAction }, { automationStore }, { insertAutomationLanePoints }] = await Promise.all([
                import('/src/modules/Command/useCases/index.ts'),
                import('/src/modules/Automation/stores/index.ts'),
                import('/src/modules/Automation/useCases/index.ts'),
            ]);
            const laneId = crypto.randomUUID();
            await executeAppAction({
                type: 'addAutomationLane',
                payload: { trackId, parameterId: `${deviceId}:satMix`, parameterName: 'Sat Mix', laneId },
            });
            const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
            if (!lane) {
                throw new Error('Sat Mix lane was not created');
            }
            await insertAutomationLanePoints(lane, { kind: 'stroke', points });
            const actual = automationStore.value?.lanes.find((candidate) => candidate.id === laneId)?.points;
            return {
                laneId,
                points: actual?.map(({ beat, value, curve, tension }) => ({ beat, value, curve, tension })),
            };
        },
        { ...seed, points }
    );
    expect(authored.points).toEqual(points);
    const laneId = authored.laneId;
    const automated = await exportWav('automated');
    const reopened = await page.evaluate(
        async ({ laneId, bufferId }) => {
            const [
                { saveProject, loadRecentProject, getRecentProjects },
                { clearCachedAudioBuffers },
                { automationStore },
                { audioBufferCache },
            ] = await Promise.all([
                import('/src/modules/Project/useCases/index.ts'),
                import('/src/modules/AudioEngine/useCases/index.ts'),
                import('/src/modules/Automation/stores/index.ts'),
                import('/src/modules/AudioEngine/stores/index.ts'),
            ]);
            const before = structuredClone(automationStore.value?.lanes.find((lane) => lane.id === laneId)?.points);
            if (!before || !(await saveProject({ requestFolderSelection: true }))) {
                throw new Error('Could not save the authored lane');
            }
            const recent = getRecentProjects().at(0);
            if (!recent) {
                throw new Error('Saved project missing from Recent');
            }
            clearCachedAudioBuffers();
            if (audioBufferCache.get(bufferId)) {
                throw new Error('Source cache was not cleared');
            }
            const loaded = await loadRecentProject(recent.key, { outgoingProject: 'discard', requireDurable: true });
            const after = automationStore.value?.lanes.find((lane) => lane.id === laneId)?.points;
            return { loaded, before, after };
        },
        { laneId, bufferId: seed.bufferId }
    );
    expect(reopened.loaded).toBe('committed');
    expect(reopened.after).toEqual(reopened.before);
    const restored = await exportWav('reopened');
    expect(await sourceWitness()).toEqual(source);

    for (const [start, end, target, opposite] of [
        [0.25, 0.75, dry, wet],
        [2.5, 3.5, wet, dry],
        [5.25, 5.75, dry, wet],
    ] as const) {
        expect(windowRms(dry, start, end)).toBeGreaterThan(0);
        expect(windowRms(wet, start, end)).toBeGreaterThan(0);
        expect(windowRms(dry, start, end, wet)).toBeGreaterThan(0);
        expect(windowRms(automated, start, end, target)).toBeLessThan(windowRms(automated, start, end, opposite));
        expect(windowRms(restored, start, end, target)).toBeLessThan(windowRms(restored, start, end, opposite));
    }
    expect(windowRms(automated, 0, 8, restored)).toBe(0);
});
