import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { setAudioDeviceRuntimeSink } from '#/modules/AudioEngine/engine/audioDeviceRuntimeSink';
import { createCrumbsNode } from '#/modules/AudioEngine/engine/CrumbsNode';
import { crumbsDescriptor } from '#/modules/AudioEngine/engine/wasmDeviceDescriptors/crumbs';
import { installWorkletGlobals, makeChannels } from '#/modules/AudioEngine/testing/wasmViewGrowthHarness';
import { CrumbsPanel } from '#/modules/Crumbs/presentations/views';
import { ensureInstance } from '#/modules/Crumbs/stores/crumbsStore';
import { acquireCrumbsTelemetry } from '#/modules/Crumbs/useCases/acquireCrumbsTelemetry';
import { retireCrumbsProjectSessions } from '#/modules/Crumbs/useCases/retireCrumbsProjectSessions';

vi.mock('#/infra/audioWorklet/workletInitShared', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/audioWorklet/workletInitShared')>()),
    ensureWorkletRegistered: async () => {},
    fetchWasmModule: async () => ({ module: wasmModule, commit: () => {}, release: () => {} }),
}));
vi.mock('#/modules/AudioEngine/worklets/crumbsProcessor.ts?worker&url', () => ({ default: 'crumbs' }));
vi.mock('#/modules/Crumbs/useCases/crumbsLifecycle/ensureCrumbsInstanceFromProject', () => ({
    ensureCrumbsInstanceFromProject: () => {},
}));
vi.mock('#/modules/Crumbs/useCases/recording/syncCrumbsRecordingState', () => ({
    syncCrumbsRecordingState: async () => {},
}));
vi.mock('#/modules/Crumbs/useCases/positionTracking', () => ({
    subscribeToPosition: () => () => {},
}));

const wasmModule = new WebAssembly.Module(
    readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'))
);
const FRAMES = 128;

type Processor = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};

type Host = {
    processor: Processor;
    port: {
        onmessage: ((event: { data: unknown }) => void) | null;
        postMessage: (message: unknown) => void;
        close: () => void;
    };
    releaseReady: () => void;
    messages: unknown[];
};

afterEach(() => {
    cleanup();
    retireCrumbsProjectSessions();
    setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    vi.unstubAllGlobals();
});

describe('live Crumbs voice telemetry', () => {
    it('carries shipped DSP readings to each panel and fences retired and offline nodes', async () => {
        const { registry } = installWorkletGlobals<Processor>();
        await import('#/modules/AudioEngine/worklets/crumbsProcessor');
        const Processor = registry.get('crumbs-processor');
        if (!Processor) {
            throw new Error('Crumbs processor did not register');
        }

        const hosts: Host[] = [];
        let holdNextReady = false;
        class WorkletNode implements Host {
            processor: Processor;
            messages: unknown[] = [];
            releaseReady: () => void = () => {};
            port = {
                onmessage: null as Host['port']['onmessage'],
                postMessage: (message: unknown) => {
                    this.messages.push(message);
                    this.processor.port.onmessage?.({ data: message });
                },
                close: () => {},
            };
            connect = () => {};
            disconnect = () => {};

            constructor() {
                this.processor = new Processor({ processorOptions: { wasmModule } });
                const hold = holdNextReady;
                holdNextReady = false;
                this.processor.port.postMessage.mockImplementation((message: { type: string }) => {
                    if (hold && message.type === 'ready') {
                        this.releaseReady = () => this.port.onmessage?.({ data: message });
                        return;
                    }
                    this.port.onmessage?.({ data: message });
                });
                hosts.push(this);
            }
        }
        vi.stubGlobal('AudioWorkletNode', WorkletNode);
        vi.stubGlobal('AudioContext', class {});

        const callbacks = new Map<number, FrameRequestCallback>();
        let nextId = 0;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            callbacks.set(++nextId, callback);
            return nextId;
        });
        vi.stubGlobal('cancelAnimationFrame', (id: number) => callbacks.delete(id));
        function poll(): void {
            const pending = [...callbacks.values()];
            callbacks.clear();
            act(() => {
                for (const callback of pending) {
                    callback(0);
                }
            });
        }
        let frame = 0;
        function renderBlock(host: Host): number {
            vi.stubGlobal('currentFrame', frame);
            const output = makeChannels(2, FRAMES);
            expect(host.processor.process([], [output])).toBe(true);
            frame += 2048;
            return Math.max(...output[0]!.map(Math.abs));
        }
        function send(host: Host, message: unknown): void {
            host.port.postMessage(message);
        }
        const native = new Set<string>();
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            acquireCrumbsTelemetry: (id: string) => ({
                ...acquireCrumbsTelemetry(id),
                isNativeOwned: () => native.has(id),
            }),
            prepareCrumbsDevice: async ({ port }) => {
                port.postMessage({ type: 'param', name: 'attack', value: 0 });
                port.postMessage({ type: 'param', name: 'release', value: 0 });
                port.postMessage({
                    type: 'loadSample',
                    loadToken: 1,
                    data: new Float32Array(48000).fill(0.25),
                    channels: 1,
                    sampleRate: 48000,
                });
                return 'ready';
            },
        });

        const context = createMockAudioContext() as ReturnType<typeof createMockAudioContext> & AudioContext;
        ensureInstance('a');
        ensureInstance('b');
        render(
            <>
                <CrumbsPanel deviceId="a" />
                <CrumbsPanel deviceId="b" />
            </>
        );
        function create(id: string, accept = true) {
            return crumbsDescriptor.create({
                context,
                collaborators: {
                    createFaustDeviceNode: async () => null,
                    getFaustModuleLatencyMs: () => 0,
                    reportLatency: () => {},
                    clearReportedLatency: () => {},
                },
                deviceId: id,
                deviceType: 'builtin-crumbs',
                onLoaded: (node) => {
                    if (!accept) {
                        node.dispose?.();
                        return false;
                    }
                    return true;
                },
            });
        }
        await create('a').loadPromise;
        await create('b').loadPromise;
        const [a, b] = hosts;
        if (!a || !b) {
            throw new Error('Missing live hosts');
        }
        send(a, { type: 'noteOn', note: 60, velocity: 100 });
        send(b, { type: 'noteOn', note: 60, velocity: 100 });
        send(b, { type: 'noteOn', note: 64, velocity: 100 });
        expect(renderBlock(a)).toBeGreaterThan(0.05);
        expect(renderBlock(b)).toBeGreaterThan(0.05);
        poll();
        expect(screen.getByText('1 voices')).toBeTruthy();
        expect(screen.getByText('2 voices')).toBeTruthy();

        send(a, { type: 'noteOff', note: 60 });
        send(b, { type: 'bypass', bypassed: true });
        renderBlock(a);
        expect(renderBlock(b)).toBe(0);
        poll();
        expect(screen.getAllByText('0 voices')).toHaveLength(2);

        send(a, { type: 'noteOn', note: 60, velocity: 100 });
        renderBlock(a);
        poll();
        expect(screen.getByText('1 voices')).toBeTruthy();
        native.add('a');
        poll();
        expect(screen.getAllByText('0 voices')).toHaveLength(2);
        native.delete('a');
        poll();
        poll();
        expect(screen.getAllByText('0 voices')).toHaveLength(2);
        renderBlock(a);
        poll();
        expect(screen.getByText('1 voices')).toBeTruthy();

        const offline = await createCrumbsNode(context);
        const offlineHost = hosts[2];
        expect(offlineHost?.messages).not.toContainEqual(expect.objectContaining({ type: 'init-sab' }));
        offline.destroy();

        act(() => retireCrumbsProjectSessions());
        act(() => ensureInstance('a'));
        renderBlock(a);
        poll();
        expect(screen.getAllByText('0 voices')).toHaveLength(2);

        holdNextReady = true;
        const stale = create('a', false);
        await vi.waitFor(() => expect(hosts).toHaveLength(4));
        const staleHost = hosts[3];
        await create('a').loadPromise;
        const replacement = hosts[4];
        if (!staleHost || !replacement) {
            throw new Error('Missing replacement hosts');
        }
        staleHost.releaseReady();
        await stale.loadPromise;
        expect(staleHost.messages).not.toContainEqual(expect.objectContaining({ type: 'init-sab' }));
        send(replacement, { type: 'noteOn', note: 60, velocity: 100 });
        renderBlock(replacement);
        poll();
        expect(screen.getByText('1 voices')).toBeTruthy();
        send(a, { type: 'noteOn', note: 64, velocity: 100 });
        renderBlock(a);
        poll();
        expect(screen.getByText('1 voices')).toBeTruthy();
    });
});
