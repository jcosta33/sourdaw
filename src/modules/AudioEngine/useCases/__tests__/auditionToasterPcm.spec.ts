import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { prepareOfflineToaster } from '#/modules/Toaster/useCases';

import { createAudioPreviewIntents } from '../../services/audioPreview/createAudioPreviewIntents';
import { initSync, ToasterInstance } from '../../wasm/daw_dsp.js';
import { playAuditionNote } from '../audition';

const { state } = vi.hoisted(() => ({ state: { tracks: [] as unknown[] } }));
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...actual,
        trackStore: {
            get value() {
                return { tracks: state.tracks };
            },
        },
    };
});

const wasmBytes = readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'));
const wasm = initSync({ module: new WebAssembly.Module(wasmBytes) });

function capture(route: 'parent' | 'child' | 'reference', key = 50): number[] {
    const toaster = new ToasterInstance(48_000, 16);
    const intents = createAudioPreviewIntents();
    try {
        // The public offline preparer sends the same default Blank Flour projection
        // as live kit loading. The boundary forwards its messages into real WASM.
        const port = {
            postMessage(message: { type: string; name: string; value: number; pad?: number }) {
                if (message.type === 'param') toaster.set_param(message.name, message.value);
                else if (message.type === 'padParam' && message.pad !== undefined) {
                    toaster.set_pad_param(message.pad, message.name, message.value);
                }
            },
        };
        prepareOfflineToaster({ deviceId: 'toaster', port: port as MessagePort });
        const controls = {
            ready: true,
            noteOn: (pad: number, velocity: number, pitch: number) => toaster.note_on(pad, velocity, pitch),
            noteOff: (pad: number) => toaster.note_off(pad),
        };
        const strip = {
            gainNode: {},
            deviceNodes: [{ deviceId: 'toaster', type: 'toaster', toasterControls: controls }],
        };
        fillAudioEngineToken({
            context: { currentTime: 0 },
            ensureTrackStrip: () => strip,
            beginAudioPreviewIntent: () => intents.beginOrdinary(),
        } as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        state.tracks = [
            { id: 'parent', devices: [{ id: 'toaster', type: 'toaster', parameterValues: {} }] },
            ...Array.from({ length: 15 }, (_, index) => ({ id: `child-${index}`, parentId: 'parent', devices: [] })),
        ];
        if (route === 'reference') toaster.note_on(14, 100, 60);
        else playAuditionNote(route === 'parent' ? 'parent' : 'child-14', key, 100);
        const pcm: number[] = [];
        for (let block = 0; block < 16; block++) {
            const base = toaster.process(128);
            pcm.push(...new Float32Array(wasm.memory.buffer, base, 128));
        }
        return pcm;
    } finally {
        intents.dispose();
        toaster.free();
    }
}

it('renders parent audition at the neutral pad pitch while child audition stays pitched', () => {
    const neutral = capture('reference');
    const parent = capture('parent');
    const highAlias = capture('parent', 74);
    const child = capture('child');
    expect(neutral.every(Number.isFinite)).toBe(true);
    expect(neutral.some((sample) => sample !== 0)).toBe(true);
    expect(parent).toEqual(neutral);
    expect(highAlias).toEqual(neutral);
    expect(child.every(Number.isFinite)).toBe(true);
    expect(child.some((sample) => sample !== 0)).toBe(true);
    expect(child).not.toEqual(neutral);
});
