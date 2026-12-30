import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MONITOR = `
class TargetMonitor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.frames = 0;
        this.power = 0;
        this.keySine = 0;
        this.keyCosine = 0;
    }
    process(inputs) {
        const input = inputs[0]?.[0];
        if (!input) return true;
        for (const sample of input) {
            if (this.frames === 0 && Math.abs(sample) < 0.0001) continue;
            const phase = 2 * Math.PI * 220 * this.frames / sampleRate;
            this.power += sample * sample;
            this.keySine += sample * Math.sin(phase);
            this.keyCosine += sample * Math.cos(phase);
            this.frames++;
            if (this.frames === Math.ceil(sampleRate * 0.55)) {
                this.port.postMessage({
                    rms: Math.sqrt(this.power / this.frames),
                    keyAmplitude: 2 * Math.hypot(this.keySine, this.keyCosine) / this.frames,
                });
                return false;
            }
        }
        return true;
    }
}
registerProcessor('gluten-target-monitor', TargetMonitor);
`;

type LiveMeasurement = { rms: number; keyAmplitude: number };

async function measureLiveTarget(page: Page, targetId: string, deviceId: string): Promise<LiveMeasurement> {
    const capture = await page.evaluateHandle(
        async ({ targetId, deviceId, source, audioUrl }) => {
            const audio: typeof import('../../src/modules/AudioEngine/useCases') = await import(audioUrl);
            const device = audio.getTrackStrip(targetId)?.deviceNodes[0];
            if (!device || device.deviceId !== deviceId) {
                throw new Error('Expected live Gluten output');
            }
            const context = device.outputNode.context;
            if (!(context instanceof AudioContext)) {
                throw new TypeError('Expected live audio context');
            }
            await context.resume();
            const monitorWindow = window as Window & { glutenTargetMonitorContext?: AudioContext };
            if (monitorWindow.glutenTargetMonitorContext !== context) {
                const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
                try {
                    await context.audioWorklet.addModule(url);
                    monitorWindow.glutenTargetMonitorContext = context;
                } finally {
                    URL.revokeObjectURL(url);
                }
            }
            const monitor = new AudioWorkletNode(context, 'gluten-target-monitor', {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [1],
            });
            let timeout = 0;
            const result = new Promise<LiveMeasurement>((resolve, reject) => {
                timeout = window.setTimeout(() => reject(new Error('Gluten live capture timed out')), 15000);
                monitor.port.onmessage = (event: MessageEvent<LiveMeasurement>) => resolve(event.data);
                monitor.onprocessorerror = () => reject(new Error('Gluten monitor failed'));
            });
            device.outputNode.connect(monitor);
            monitor.connect(context.destination);
            return {
                result,
                cleanup() {
                    window.clearTimeout(timeout);
                    device.outputNode.disconnect(monitor);
                    monitor.disconnect();
                    monitor.port.close();
                },
            };
        },
        { targetId, deviceId, source: MONITOR, audioUrl: '/src/modules/AudioEngine/useCases/index.ts' }
    );
    try {
        await page.keyboard.press('Home');
        await page.getByTestId('transport-play').click();
        try {
            return await capture.evaluate((state) => state.result);
        } finally {
            await page.getByTestId('transport-play').click();
        }
    } finally {
        await capture.evaluate((state) => state.cleanup());
        await capture.dispose();
    }
}

test('Gluten follows and clears the selected external key in live and exported audio', async ({ page }) => {
    test.setTimeout(120_000);
    await setupWorkspace(page);
    await launch_new_project(page);

    const setup = await page.evaluate(
        async (urls) => {
            const command: typeof import('../../src/modules/Command/useCases') = await import(urls.command);
            const audio: typeof import('../../src/modules/AudioEngine/useCases') = await import(urls.audio);
            const sampleRate = 48_000;
            const frames = sampleRate * 2;
            const keyId = crypto.randomUUID();
            const targetId = crypto.randomUUID();
            const deviceId = crypto.randomUUID();

            function tone(frequency: number, amplitude: number): AudioBuffer {
                const buffer = new AudioBuffer({ numberOfChannels: 2, length: frames, sampleRate });
                for (let channel = 0; channel < 2; channel++) {
                    const samples = buffer.getChannelData(channel);
                    for (let frame = 0; frame < frames; frame++) {
                        samples[frame] = amplitude * Math.sin((2 * Math.PI * frequency * frame) / sampleRate);
                    }
                }
                return buffer;
            }

            await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
            await command.executeAppAction({
                type: 'addTrack',
                payload: { id: keyId, name: 'Key', kind: 'audio', select: false },
            });
            await command.executeAppAction({
                type: 'addTrack',
                payload: { id: targetId, name: 'Target', kind: 'audio', select: true },
            });
            for (const source of [
                { trackId: keyId, name: 'Key tone', frequency: 220, amplitude: 0.8 },
                { trackId: targetId, name: 'Target tone', frequency: 110, amplitude: 0.05 },
            ]) {
                const audioBufferId = audio.cacheAudioBuffer({ buffer: tone(source.frequency, source.amplitude) });
                await command.executeAppAction({
                    type: 'addClip',
                    payload: {
                        trackId: source.trackId,
                        name: source.name,
                        startBeat: 0,
                        endBeat: 4,
                        type: 'audio',
                        audioBufferId,
                    },
                });
            }
            await command.executeAppAction({
                type: 'addDevice',
                payload: { trackId: targetId, deviceId, deviceType: 'gluten' },
            });
            for (const parameter of [
                { paramId: 'amount', value: 100 },
                { paramId: 'threshold', value: -20 },
                { paramId: 'ratio', value: 8 },
                { paramId: 'attack', value: 1 },
                { paramId: 'release', value: 100 },
                { paramId: 'autoMakeup', value: 0 },
                { paramId: 'autoRelease', value: 0 },
                { paramId: 'extSidechain', value: 1 },
            ]) {
                await command.executeAppAction({
                    type: 'setDeviceParameter',
                    payload: { deviceId, ...parameter, automationRecordingPolicy: 'suppressed' },
                });
            }
            return { keyId, targetId, deviceId, sampleRate };
        },
        { command: '/src/modules/Command/useCases/index.ts', audio: '/src/modules/AudioEngine/useCases/index.ts' }
    );

    async function measure() {
        return page.evaluate(
            async ({ targetId, sampleRate, audioUrl }) => {
                const audio: typeof import('../../src/modules/AudioEngine/useCases') = await import(audioUrl);
                const warnings: string[] = [];
                const stems = await audio.exportStems({
                    durationBeats: 4,
                    sampleRate,
                    tailSeconds: 0,
                    onWarning: (message) => warnings.push(message),
                });
                const stem = stems.get(targetId);
                if (!stem) {
                    throw new Error('Expected target stem');
                }
                const samples = stem.getChannelData(0);
                let power = 0;
                let keySine = 0;
                let keyCosine = 0;
                for (let frame = 0; frame < samples.length; frame++) {
                    const sample = samples[frame] ?? 0;
                    const phase = (2 * Math.PI * 220 * frame) / sampleRate;
                    power += sample * sample;
                    keySine += sample * Math.sin(phase);
                    keyCosine += sample * Math.cos(phase);
                }
                return {
                    rms: Math.sqrt(power / samples.length),
                    keyAmplitude: (2 * Math.hypot(keySine, keyCosine)) / samples.length,
                    warnings,
                };
            },
            { ...setup, audioUrl: '/src/modules/AudioEngine/useCases/index.ts' }
        );
    }

    const unkeyed = await measure();
    expect(unkeyed.warnings).toEqual([]);
    expect(unkeyed.rms).toBeGreaterThan(0.01);
    const liveUnkeyed = await measureLiveTarget(page, setup.targetId, setup.deviceId);
    expect(liveUnkeyed.rms).toBeGreaterThan(0.01);

    const toggle = page.getByRole('button', { name: 'Toggle inspector' });
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') {
        await toggle.click();
    }
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByTestId(`device-card-${setup.deviceId}`).click();
    const key = inspector.getByTestId('sidechain-key-select');
    const status = inspector.getByTestId('sidechain-key-status');
    await expect(key).toHaveValue('');
    await key.selectOption({ label: 'Key' });
    await expect(status).toContainText('Connected: Key (post-fader)');

    const keyed = await measure();
    expect(keyed.warnings).toEqual([]);
    expect(20 * Math.log10(keyed.rms / unkeyed.rms)).toBeLessThanOrEqual(-6);
    expect(keyed.keyAmplitude).toBeLessThan(0.001);
    const liveKeyed = await measureLiveTarget(page, setup.targetId, setup.deviceId);
    expect(20 * Math.log10(liveKeyed.rms / liveUnkeyed.rms)).toBeLessThanOrEqual(-6);
    expect(liveKeyed.keyAmplitude).toBeLessThan(0.001);

    async function setExternalKey(value: number) {
        await page.evaluate(
            async ({ commandUrl, deviceId, value }) => {
                const command: typeof import('../../src/modules/Command/useCases') = await import(commandUrl);
                await command.executeAppAction({
                    type: 'setDeviceParameter',
                    payload: { deviceId, paramId: 'extSidechain', value, automationRecordingPolicy: 'suppressed' },
                });
            },
            { commandUrl: '/src/modules/Command/useCases/index.ts', deviceId: setup.deviceId, value }
        );
    }

    const routeBeforeSave = await page.evaluate(
        async ({ routingUrl }) => {
            const routing: typeof import('../../src/modules/Routing/stores') = await import(routingUrl);
            return structuredClone(routing.sidechainStore.value?.routes);
        },
        { routingUrl: '/src/modules/Routing/stores/index.ts' }
    );
    expect(routeBeforeSave).toHaveLength(1);
    await setExternalKey(0);
    const internal = await measure();
    expect(internal.warnings).toEqual([]);
    expect(internal.rms / unkeyed.rms).toBeCloseTo(1, 3);
    await setExternalKey(1);

    const reopenedRoutes = await page.evaluate(
        async ({ projectUrl, storeUrl, routingUrl, commandUrl, targetId }) => {
            const project: typeof import('../../src/modules/Project/useCases') = await import(projectUrl);
            const stores: typeof import('../../src/modules/Project/stores') = await import(storeUrl);
            const routing: typeof import('../../src/modules/Routing/stores') = await import(routingUrl);
            const command: typeof import('../../src/modules/Command/useCases') = await import(commandUrl);
            const createdAt = stores.projectStore.value?.createdAt;
            if (createdAt === undefined) {
                throw new Error('Expected project identity');
            }
            const key = project.getProjectSnapshotKey(createdAt);
            if (!(await project.saveProject())) {
                throw new Error('Save refused');
            }
            if ((await project.loadRecentProject(key, { outgoingProject: 'discard' })) !== 'committed') {
                throw new Error('Reopen refused');
            }
            await command.executeAppAction({ type: 'selectTrack', payload: { trackId: targetId } });
            return structuredClone(routing.sidechainStore.value?.routes);
        },
        {
            projectUrl: '/src/modules/Project/useCases/index.ts',
            storeUrl: '/src/modules/Project/stores/index.ts',
            routingUrl: '/src/modules/Routing/stores/index.ts',
            commandUrl: '/src/modules/Command/useCases/index.ts',
            targetId: setup.targetId,
        }
    );
    expect(reopenedRoutes).toEqual(routeBeforeSave);
    await inspector.getByTestId(`device-card-${setup.deviceId}`).click();
    await expect(key).toHaveValue(setup.keyId);
    const reopened = await measure();
    expect(reopened.warnings).toEqual([]);
    expect(reopened.rms / keyed.rms).toBeCloseTo(1, 3);
    expect(reopened.keyAmplitude).toBeLessThan(0.001);
    const liveReopened = await measureLiveTarget(page, setup.targetId, setup.deviceId);
    expect(liveReopened.rms / liveKeyed.rms).toBeCloseTo(1, 2);
    expect(liveReopened.keyAmplitude).toBeLessThan(0.001);

    await key.selectOption({ value: '' });
    await expect(status).toContainText('No key connected.');
    const cleared = await measure();
    expect(cleared.warnings).toEqual([]);
    expect(cleared.rms / unkeyed.rms).toBeCloseTo(1, 3);
    const liveCleared = await measureLiveTarget(page, setup.targetId, setup.deviceId);
    expect(liveCleared.rms / liveUnkeyed.rms).toBeCloseTo(1, 2);
});
