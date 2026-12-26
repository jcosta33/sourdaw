import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test('assigning and clearing Key Input on the built-in Sidechain Compressor ducks and restores the target stem', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await setupWorkspace(page);
    await launch_new_project(page);

    const setup = await page.evaluate(
        async (urls) => {
            const command: typeof import('../../src/modules/Command/useCases') = await import(urls.command);
            const audio: typeof import('../../src/modules/AudioEngine/useCases') = await import(urls.audio);

            if (typeof OfflineAudioContext !== 'function') {
                throw new TypeError('The sidechain key input test requires real Web Audio');
            }

            const sampleRate = 48_000;
            const frameCount = sampleRate * 2;
            const drumsTrackId = crypto.randomUUID();
            const bassTrackId = crypto.randomUUID();
            const deviceId = crypto.randomUUID();

            function makeSineBuffer(frequencyHz: number, amplitude: number): AudioBuffer {
                const buffer = new AudioBuffer({ numberOfChannels: 2, length: frameCount, sampleRate });
                for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
                    const samples = buffer.getChannelData(channel);
                    for (let frame = 0; frame < samples.length; frame++) {
                        samples[frame] = amplitude * Math.sin((2 * Math.PI * frequencyHz * frame) / sampleRate);
                    }
                }
                return buffer;
            }

            await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
            await command.executeAppAction({
                type: 'addTrack',
                payload: { id: drumsTrackId, name: 'Drums', kind: 'audio', select: false },
            });
            await command.executeAppAction({
                type: 'addTrack',
                payload: { id: bassTrackId, name: 'Bass', kind: 'audio', select: true },
            });

            const drumsBufferId = audio.cacheAudioBuffer({ buffer: makeSineBuffer(220, 0.8) });
            // Keep Bass well below the -20 dB threshold so a self-keyed compressor causes 0 dB reduction.
            const bassBufferId = audio.cacheAudioBuffer({ buffer: makeSineBuffer(110, 0.05) });

            await command.executeAppAction({
                type: 'addClip',
                payload: {
                    trackId: drumsTrackId,
                    name: 'Drums Key',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'audio',
                    audioBufferId: drumsBufferId,
                },
            });
            await command.executeAppAction({
                type: 'addClip',
                payload: {
                    trackId: bassTrackId,
                    name: 'Bass Tone',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'audio',
                    audioBufferId: bassBufferId,
                },
            });
            await command.executeAppAction({
                type: 'addDevice',
                payload: { trackId: bassTrackId, deviceId, deviceType: 'builtin-sidechain-compressor' },
            });
            await command.executeAppAction({
                type: 'setDeviceParameter',
                payload: {
                    deviceId,
                    paramId: 'sc-comp-threshold',
                    value: -20,
                    automationRecordingPolicy: 'suppressed',
                },
            });
            await command.executeAppAction({
                type: 'setDeviceParameter',
                payload: {
                    deviceId,
                    paramId: 'sc-comp-ratio',
                    value: 8,
                    automationRecordingPolicy: 'suppressed',
                },
            });
            await command.executeAppAction({
                type: 'setDeviceParameter',
                payload: {
                    deviceId,
                    paramId: 'sc-comp-attack',
                    value: 5,
                    automationRecordingPolicy: 'suppressed',
                },
            });
            await command.executeAppAction({
                type: 'setDeviceParameter',
                payload: {
                    deviceId,
                    paramId: 'sc-comp-release',
                    value: 100,
                    automationRecordingPolicy: 'suppressed',
                },
            });
            await command.executeAppAction({
                type: 'setDeviceParameter',
                payload: {
                    deviceId,
                    paramId: 'sc-comp-makeup',
                    value: 0,
                    automationRecordingPolicy: 'suppressed',
                },
            });

            return { bassTrackId, deviceId, sampleRate };
        },
        {
            command: '/src/modules/Command/useCases/index.ts',
            audio: '/src/modules/AudioEngine/useCases/index.ts',
        }
    );

    async function measureBassStemRms(): Promise<{ rms: number; warnings: string[] }> {
        return page.evaluate(
            async ({ audioUrl, bassTrackId, sampleRate }) => {
                const audio: typeof import('../../src/modules/AudioEngine/useCases') = await import(audioUrl);
                const warnings: string[] = [];
                const stems = await audio.exportStems({
                    durationBeats: 4,
                    sampleRate,
                    tailSeconds: 0,
                    onWarning: (message: string) => warnings.push(message),
                });
                const stem = stems.get(bassTrackId);
                if (!stem) {
                    throw new Error('Expected Bass stem in exportStems result');
                }
                let sum = 0;
                let count = 0;
                for (let channel = 0; channel < stem.numberOfChannels; channel++) {
                    for (const sample of stem.getChannelData(channel)) {
                        sum += sample * sample;
                        count++;
                    }
                }
                return { rms: Math.sqrt(sum / count), warnings };
            },
            {
                audioUrl: '/src/modules/AudioEngine/useCases/index.ts',
                bassTrackId: setup.bassTrackId,
                sampleRate: setup.sampleRate,
            }
        );
    }

    const unkeyed = await measureBassStemRms();
    expect(unkeyed.warnings).toEqual([]);
    expect(unkeyed.rms).toBeGreaterThan(0.01);

    const inspectorToggle = page.getByRole('button', { name: 'Toggle inspector' });
    if ((await inspectorToggle.getAttribute('aria-pressed')) !== 'true') {
        await inspectorToggle.click();
    }
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await expect(inspector).toBeVisible();

    await inspector.getByTestId(`device-card-${setup.deviceId}`).click();

    const keySelect = inspector.getByTestId('sidechain-key-select');
    const status = inspector.getByTestId('sidechain-key-status');
    await expect(keySelect).toBeVisible();
    await expect(keySelect).toHaveValue('');
    await expect(status).toContainText('No key connected.');

    await keySelect.selectOption({ label: 'Drums' });
    await expect(status).toContainText('Connected: Drums (post-fader)');

    const keyed = await measureBassStemRms();
    expect(keyed.warnings).toEqual([]);
    const reductionDb = 20 * Math.log10(keyed.rms / unkeyed.rms);
    expect(reductionDb).toBeLessThanOrEqual(-6);

    await keySelect.selectOption({ value: '' });
    await expect(status).toContainText('No key connected.');

    const cleared = await measureBassStemRms();
    expect(cleared.warnings).toEqual([]);
    expect(cleared.rms / unkeyed.rms).toBeCloseTo(1, 3);
});
