import { describe, expect, it } from 'vitest';

import { fromToasterKitState, toToasterKitState } from '../../models/ToasterKitState';
import { createDefaultToasterDeviceState } from '../createDefaultToasterDeviceState';
import { getToasterPresetDeviceState } from '../getToasterPresetDeviceState';
import { projectToasterKitToNativePatch } from '../projectToasterKitToNativePatch';

describe('getToasterPresetDeviceState', () => {
    it('returns a serialized kit state for a known preset id', () => {
        const state = getToasterPresetDeviceState('808-classic');
        expect(state).not.toBeNull();
        expect(state?.version).toBeDefined();
        expect(state?.data).toBeDefined();
        const kit = state?.data?.kit as Record<string, unknown> | undefined;
        const pads = kit?.pads as unknown[] | undefined;
        expect(pads).toBeDefined();
        expect(pads?.length).toBeGreaterThan(0);
    });

    it('round-trips only the three Sourdough 808 tom calibration identities and projects them to native', () => {
        const captured = getToasterPresetDeviceState('808-classic');
        const kit = fromToasterKitState(captured);
        const reopened = toToasterKitState(kit);
        expect(reopened).toEqual(captured);
        const marked = kit.pads.filter((pad) => pad.engineParams.calibrated_tom_engine !== undefined);
        expect(marked.map((pad) => [pad.id, pad.engineParams.calibrated_tom_engine])).toEqual([
            [6, 20],
            [7, 21],
            [8, 22],
        ]);
        const patch = projectToasterKitToNativePatch({ deviceState: reopened });
        expect(patch).toMatchObject({
            pad6_engine_type: 20,
            pad6_calibrated_tom_engine: 20,
            pad7_engine_type: 21,
            pad7_calibrated_tom_engine: 21,
            pad8_engine_type: 22,
            pad8_calibrated_tom_engine: 22,
        });
        delete kit.pads[6]?.engineParams.calibrated_tom_engine;
        expect(projectToasterKitToNativePatch({ deviceState: toToasterKitState(kit) }).pad6_calibrated_tom_engine).toBe(
            0
        );
    });

    it('round-trips the Blank Flour crash and ride without changing the engine or chunk ids', () => {
        const original = getToasterPresetDeviceState('init');
        expect(original?.version).toBe(1);
        const restored = fromToasterKitState(original);
        const reopened = toToasterKitState(restored);
        expect(reopened).toEqual(original);

        expect(restored.pads[9]).toMatchObject({
            id: 9,
            name: 'Crash',
            engineType: 'cymbal',
            engineParams: { cymbal_articulation: 2 },
        });
        expect(restored.pads[10]).toMatchObject({
            id: 10,
            name: 'Ride',
            engineType: 'cymbal',
            engineParams: { cymbal_articulation: 1 },
        });

        expect(projectToasterKitToNativePatch({ deviceState: reopened })).toMatchObject({
            pad9_engine_type: 6,
            pad9_cymbal_articulation: 2,
            pad10_engine_type: 6,
            pad10_cymbal_articulation: 1,
        });
    });

    it('keeps old or missing state on the omitted voicing after re-save', () => {
        const legacy = {
            version: 1,
            data: {
                kit: {
                    name: 'Blank Flour',
                    pads: [
                        null,
                        null,
                        null,
                        null,
                        null,
                        null,
                        null,
                        null,
                        null,
                        { name: 'Crash', engineType: 'cymbal', engineParams: { cymbal_articulation: 'bad' } },
                        { name: 'Ride', engineType: 'cymbal' },
                    ],
                },
            },
        };
        for (const prior of [legacy, undefined]) {
            const reSaved = toToasterKitState(fromToasterKitState(prior));
            const native = projectToasterKitToNativePatch({ deviceState: reSaved });
            expect(native.pad9_engine_type).toBe(6);
            expect(native.pad10_engine_type).toBe(6);
            expect(native.pad9_cymbal_articulation).toBeUndefined();
            expect(native.pad10_cymbal_articulation).toBeUndefined();
        }
    });

    it('persists explicit hand percussion through the version 1 chunk and native patch', () => {
        const original = getToasterPresetDeviceState('latin-bread');
        expect(original?.version).toBe(1);
        const reopened = toToasterKitState(fromToasterKitState(original));
        expect(reopened).toEqual(original);
        expect(projectToasterKitToNativePatch({ deviceState: reopened })).toMatchObject({
            pad7_engine_type: 11,
            pad7_hand_percussion_articulation: 1,
            pad11_engine_type: 11,
            pad11_hand_percussion_articulation: 3,
            pad13_engine_type: 11,
            pad13_hand_percussion_articulation: 4,
        });
        expect(projectToasterKitToNativePatch({ deviceState: createDefaultToasterDeviceState() })).toMatchObject({
            pad13_engine_type: 11,
            pad13_hand_percussion_articulation: 4,
        });
    });

    it('keeps old factory and user pads, and a missing chunk, on legacy percussion', () => {
        const original = getToasterPresetDeviceState('latin-bread');
        const legacyFactory = fromToasterKitState(original);
        for (const pad of legacyFactory.pads) {
            delete pad.engineParams.hand_percussion_articulation;
        }
        const edited = {
            ...legacyFactory,
            pads: legacyFactory.pads.map((pad) => (pad.id === 7 ? { ...pad, name: 'My scrape', tune: -3 } : pad)),
        };
        for (const kit of [legacyFactory, edited]) {
            const state = toToasterKitState(kit);
            const reopened = toToasterKitState(fromToasterKitState(state));
            expect(reopened).toEqual(state);
            const native = projectToasterKitToNativePatch({ deviceState: reopened });
            expect(native.pad7_engine_type).toBe(11);
            expect(native.pad7_tune).toBe(kit.pads[7]?.tune);
            expect(native.pad7_hand_percussion_articulation).toBeUndefined();
            expect(native.pad11_hand_percussion_articulation).toBeUndefined();
            expect(native.pad13_hand_percussion_articulation).toBeUndefined();
        }
        const fallback = projectToasterKitToNativePatch({ deviceState: null });
        expect(fallback.pad13_engine_type).toBe(11);
        expect(fallback.pad13_hand_percussion_articulation).toBeUndefined();
    });

    it('voices the DnB rides and keeps Festival Impact distinct from its Crash', () => {
        const dnb = projectToasterKitToNativePatch({ deviceState: getToasterPresetDeviceState('dnb-roller') });
        expect(dnb).toMatchObject({
            pad5_engine_type: 6,
            pad5_cymbal_articulation: 1,
            pad9_cymbal_articulation: 2,
            pad10_engine_type: 6,
            pad10_cymbal_articulation: 1,
        });
        expect(dnb.pad5_decay).toBeLessThan(dnb.pad10_decay!);
        expect(dnb.pad5_tone).toBeGreaterThan(dnb.pad10_tone!);
        expect(dnb.pad2_cymbal_articulation).toBeUndefined();
        expect(dnb.pad3_cymbal_articulation).toBeUndefined();

        const festival = projectToasterKitToNativePatch({ deviceState: getToasterPresetDeviceState('edm-festival') });
        expect(festival.pad5_engine_type).toBe(8);
        expect(festival.pad5_cymbal_articulation).toBeUndefined();
        expect(festival.pad9_cymbal_articulation).toBe(2);
    });

    it('keeps a saved legacy Festival Impact cymbal through a version-1 round trip', () => {
        const legacy = {
            version: 1,
            data: {
                kit: {
                    name: 'Festival Loaf',
                    pads: [
                        null,
                        null,
                        null,
                        null,
                        null,
                        { name: 'Impact', engineType: 'cymbal', decay: 0.9, sendReverb: 0.5 },
                    ],
                },
            },
        };
        const restored = fromToasterKitState(legacy);
        expect(restored.pads[5]).toMatchObject({ name: 'Impact', engineType: 'cymbal', decay: 0.9, sendReverb: 0.5 });
        const saved = toToasterKitState(restored);
        const reopened = fromToasterKitState(saved);
        expect(reopened.pads[5]).toEqual(restored.pads[5]);
        const patch = projectToasterKitToNativePatch({ deviceState: saved });
        expect(patch.pad5_engine_type).toBe(6);
        expect(patch.pad5_cymbal_articulation).toBeUndefined();
    });

    it('returns null for an unknown preset id', () => {
        expect(getToasterPresetDeviceState('nonexistent-kit')).toBeNull();
    });

    it('does not mutate the factory catalog between calls', () => {
        const first = getToasterPresetDeviceState('init');
        const second = getToasterPresetDeviceState('init');
        expect(first).toEqual(second);
        // Mutating the first result should not affect the second
        const firstKit = first?.data?.kit as Record<string, unknown> | undefined;
        const firstPads = firstKit?.pads as Array<Record<string, unknown>> | undefined;
        if (firstPads?.[0]) {
            firstPads[0].name = 'mutated';
        }
        const third = getToasterPresetDeviceState('init');
        const thirdKit = third?.data?.kit as Record<string, unknown> | undefined;
        const thirdPads = thirdKit?.pads as Array<Record<string, unknown>> | undefined;
        expect(thirdPads?.[0]?.name).not.toBe('mutated');
    });
});
