import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { initSync, ToasterInstance } from '../../../../../public/wasm/daw-dsp/daw_dsp.js';
import { fromToasterKitState, toToasterKitState } from '../../models/ToasterKitState';
import { TOASTER_PRESETS } from '../../repositories/toasterPresets';
import { getToasterPadCapabilities } from '../getToasterPadCapabilities';
import { projectToasterKitToEngineMessages } from '../projectToasterKitToEngineMessages';

import type { ToasterKit } from '../../models/ToasterKit';

const { memory } = initSync({
    module: new WebAssembly.Module(readFileSync(resolve('public/wasm/daw-dsp/daw_dsp_bg.wasm'))),
});
const cases = new Map<string, { kit: ToasterKit; pad: number }>();
for (const { kit } of TOASTER_PRESETS) {
    for (const [index, pad] of kit.pads.entries()) {
        if (!cases.has(pad.engineType)) {
            cases.set(pad.engineType, { kit, pad: index });
        }
    }
}
const legacyKit = fromToasterKitState(undefined);
if (legacyKit.pads[14]?.engineType !== 'perc-generic') {
    throw new Error('Legacy pad 14 must use perc-generic');
}
cases.set('perc-generic', { kit: legacyKit, pad: 14 });

function render(kit: ToasterKit, pad: number, name: string, value: number): Float32Array {
    const engine = new ToasterInstance(48_000, kit.pads.length);
    const samples = new Float32Array(24_000);
    try {
        for (const message of projectToasterKitToEngineMessages({ kit })) {
            if (message.type === 'param') {
                engine.set_param(message.name, message.name === 'delay_time' ? message.value / 1000 : message.value);
            } else {
                engine.set_pad_param(message.pad, message.name, message.value);
            }
        }
        engine.set_pad_param(pad, 'muted', 0);
        for (let i = 0; i < kit.pads.length; i++) {
            engine.set_pad_param(i, 'soloed', 0);
        }
        engine.set_pad_param(pad, 'volume', 0.8);
        engine.set_pad_param(pad, 'send_reverb', 0);
        engine.set_pad_param(pad, 'send_delay', 0);
        engine.set_pad_param(pad, name, value);
        engine.note_on(pad, 100, 60);
        for (let frame = 0; frame < samples.length; frame += 128) {
            const count = Math.min(128, samples.length - frame);
            samples.set(new Float32Array(memory.buffer, engine.process(count), count), frame);
        }
        expect(engine.get_nan_flush_count()).toBe(0);
        expect(samples.every(Number.isFinite)).toBe(true);
        expect(samples.some((sample) => Math.abs(sample) > 0.00001)).toBe(true);
        return samples;
    } finally {
        engine.free();
    }
}

function variant(voice: string, change: (kit: ToasterKit, pad: number) => void): { kit: ToasterKit; pad: number } {
    const base = cases.get(voice);
    if (!base) {
        throw new Error(`Missing voice ${voice}`);
    }
    const kit = structuredClone(base.kit);
    change(kit, base.pad);
    return { kit, pad: base.pad };
}

const variants = [
    [
        'f32 engine boundary',
        variant('clap', (kit, pad) => {
            kit.pads[pad]!.engineParams.engine_type = 33.999999;
        }),
    ],
    [
        'legacy ID 3',
        variant('perc-generic', (kit, pad) => {
            kit.pads[pad]!.engineParams.engine_type = 3;
        }),
    ],
    [
        'legacy ID 9',
        variant('perc-generic', (kit, pad) => {
            kit.pads[pad]!.engineParams.engine_type = 9;
        }),
    ],
    [
        'legacy ID 10',
        variant('perc-generic', (kit, pad) => {
            kit.pads[pad]!.engineParams.engine_type = 10;
        }),
    ],
    [
        'legacy ID 12',
        variant('perc-generic', (kit, pad) => {
            kit.pads[pad]!.engineParams.engine_type = 12;
        }),
    ],
    [
        'fractional new ID fallback',
        variant('clap', (kit, pad) => {
            kit.pads[pad]!.engineParams.engine_type = 34.5;
        }),
    ],
    [
        'f32 open boundary',
        variant('hihat-closed', (kit, pad) => {
            kit.pads[pad]!.engineParams.open = 0.500000001;
        }),
    ],
    [
        'f32 cymbal source',
        variant('hihat-909', (kit, pad) => {
            kit.pads[pad]!.engineParams.cymbal_source = 1.00000001;
        }),
    ],

    [
        'sample alias',
        variant('perc-generic', (kit, pad) => {
            kit.pads[pad]!.engineType = 'sample';
        }),
    ],
    [
        'CR78 drum',
        variant('perc-generic', (kit, pad) => {
            kit.pads[pad]!.engineType = 'cr78-drum';
        }),
    ],
    [
        'CR78 metallic',
        variant('perc-generic', (kit, pad) => {
            kit.pads[pad]!.engineType = 'cr78-metallic';
        }),
    ],
    [
        'out of range fallback',
        variant('clap', (kit, pad) => {
            kit.pads[pad]!.engineParams.engine_type = 999;
        }),
    ],
    [
        'fractional legacy override',
        variant('clap', (kit, pad) => {
            kit.pads[pad]!.engineParams.engine_type = 14.8;
        }),
    ],
    [
        'FM override reset order',
        variant('fm-perc', (kit, pad) => {
            delete kit.percussionShaping;
            kit.pads[pad]!.engineParams = { mod_amount: 2, engine_type: 8 };
        }),
    ],

    [
        'legacy kick',
        variant('kick-808', (kit, pad) => {
            kit.circuitCrunch = false;
            delete kit.pads[pad]!.engineParams.resonator_tuning;
        }),
    ],
    [
        'legacy rim',
        variant('rimshot', (kit) => {
            delete kit.percussionShaping;
            kit.circuitCrunch = false;
        }),
    ],
    [
        'legacy clave',
        variant('clave', (kit) => {
            delete kit.percussionShaping;
            kit.circuitCrunch = false;
        }),
    ],
    [
        'legacy FM override',
        variant('fm-perc', (kit, pad) => {
            delete kit.percussionShaping;
            kit.pads[pad]!.engineParams.mod_amount = 2;
        }),
    ],
    [
        'shaped FM override',
        variant('fm-perc', (kit, pad) => {
            kit.percussionShaping = true;
            kit.pads[pad]!.engineParams.mod_amount = 2;
        }),
    ],
    [
        'legacy 909 hat',
        variant('hihat-909', (kit, pad) => {
            kit.pads[pad]!.engineParams = { open: 0 };
        }),
    ],
    [
        'open 909 hat',
        variant('hihat-909', (kit, pad) => {
            kit.pads[pad]!.engineParams.open = 1;
        }),
    ],
    [
        'closed override on open hat',
        variant('hihat-open', (kit, pad) => {
            kit.pads[pad]!.engineParams.open = 0;
        }),
    ],
    [
        'open override on closed hat',
        variant('hihat-closed', (kit, pad) => {
            kit.pads[pad]!.engineParams.open = 1;
        }),
    ],
    [
        'legacy FM kick override',
        variant('fm-kick', (kit, pad) => {
            delete kit.percussionShaping;
            kit.pads[pad]!.engineParams.mod_amount = 2;
        }),
    ],
] as const;

describe('pad capabilities against shipped Toaster PCM', () => {
    it('leaves saved inert values intact across the kit codec', () => {
        const { kit, pad } = variant('clap', (draft, index) => {
            draft.pads[index]!.tone = 0.73;
            draft.pads[index]!.tune = -7;
        });
        const before = structuredClone(kit);
        expect(getToasterPadCapabilities(kit, kit.pads[pad]!).tone).toBe(false);
        expect(kit).toEqual(before);
        const reopened = fromToasterKitState(toToasterKitState(kit));
        expect(reopened.pads[pad]!.tone).toBe(0.73);
        expect(reopened.pads[pad]!.tune).toBe(-7);
        expect(getToasterPadCapabilities(reopened, reopened.pads[pad]!).tone).toBe(false);
    });

    it('keeps unknown prior voices usable and resolves a finite override', () => {
        const { kit, pad } = variant('clap', (draft, index) => {
            Object.assign(draft.pads[index]!, { engineType: 'future-voice' });
        });
        expect(getToasterPadCapabilities(kit, kit.pads[pad]!)).toEqual({
            tune: true,
            hit: true,
            tone: true,
            crunch: true,
        });
        kit.pads[pad]!.engineParams.engine_type = 19;
        expect(getToasterPadCapabilities(kit, kit.pads[pad]!).tone).toBe(false);
    });

    it.each([...cases.entries(), ...variants])('%s describes audible controls', (_voice, { kit, pad }) => {
        const capabilities = getToasterPadCapabilities(kit, kit.pads[pad]!);
        for (const [capability, name, low, high] of [
            ['tune', 'tune', -12, 12],
            ['hit', 'decay', 0, 1],
            ['tone', 'tone', 0.1, 0.9],
            ['crunch', 'drive', 0, 8],
        ] as const) {
            const a = render(kit, pad, name, low);
            const b = render(kit, pad, name, high);
            expect(
                a.some((sample, i) => sample !== b[i]),
                `${kit.name} / ${kit.pads[pad]!.name} / ${capability}`
            ).toBe(capabilities[capability]);
        }
    });
});
