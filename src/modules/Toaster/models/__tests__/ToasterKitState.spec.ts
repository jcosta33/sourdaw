import { describe, expect, it } from 'vitest';

import { createDefaultToasterDeviceState } from '../../useCases/createDefaultToasterDeviceState';
import { createDefaultKit } from '../ToasterKit';
import { fromToasterKitState, toToasterKitState, TOASTER_KIT_STATE_VERSION } from '../ToasterKitState';

/**
 * The kit chunk is wire format. Its reader has to survive anything the document can
 * hand it — a chunk written by a newer build, a hand-edited project file, a
 * half-written payload from a peer — and always return a structurally complete kit,
 * because the sequencer, the engine projection and the panel all index into it
 * directly and a missing pad or pattern is a crash rather than a wrong sound.
 */
describe('toasterKitState codec', () => {
    it('round-trips the authored default without opting older or partial chunks in', () => {
        const created = createDefaultToasterDeviceState();
        const authored = fromToasterKitState(created);
        expect(authored.pads.map((pad) => pad.engineParams.resonator_tuning)).toEqual(Array(16).fill(1));
        expect(
            authored.pads
                .filter((pad) => Object.hasOwn(pad.engineParams, 'cymbal_articulation'))
                .map((pad) => [pad.id, pad.engineParams.cymbal_articulation])
        ).toEqual([
            [9, 2],
            [10, 1],
        ]);
        expect(authored.modalVoicing).toBe('named');
        expect(authored.percussionShaping).toBe(true);
        expect(authored.pads[13]?.engineParams.hand_percussion_articulation).toBe(4);
        expect(authored).not.toHaveProperty('circuitCrunch');
        expect(toToasterKitState(authored)).toEqual(created);

        const legacyPad = { engineType: 'kick-808', tune: -5 };
        for (const chunk of [
            undefined,
            { version: 1, data: { kit: {} } },
            { version: 1, data: { kit: { name: 'Plain Bread', masterGain: 1 } } },
            { version: 1, data: { kit: { pads: [null] } } },
            { version: 1, data: { kit: { pads: [legacyPad] } } },
            { version: 1, data: { kit: { pads: [{ ...legacyPad, engineParams: { resonator_tuning: '1' } }] } } },
        ]) {
            const reopened = fromToasterKitState(toToasterKitState(fromToasterKitState(chunk)));
            expect(reopened.masterGain).toBe(1);
            expect(reopened).not.toHaveProperty('modalVoicing');
            expect(reopened).not.toHaveProperty('percussionShaping');
            expect(reopened).not.toHaveProperty('circuitCrunch');
            expect(reopened.pads.every((pad) => pad.engineParams.resonator_tuning === undefined)).toBe(true);
            expect(reopened.pads.every((pad) => !Object.hasOwn(pad.engineParams, 'cymbal_articulation'))).toBe(true);
            expect(reopened.pads.every((pad) => !Object.hasOwn(pad.engineParams, 'hand_percussion_articulation'))).toBe(
                true
            );
        }
        const legacy = fromToasterKitState({ version: 1, data: { kit: { pads: [legacyPad] } } });
        expect(legacy.pads[0]?.tune).toBe(-5);
        const reopened = fromToasterKitState(toToasterKitState(legacy));
        expect(reopened.pads[0]?.tune).toBe(-5);
        expect(reopened.pads[0]?.volume).toBe(0.8);
    });

    it('restores the B pattern and morph controls while accepting older payloads without morph', () => {
        const kit = createDefaultKit();
        const b = structuredClone(kit.patterns[0]!);
        b.id = 'B1';
        b.name = 'Pattern B1';
        b.tracks[0]!.steps[1]!.active = true;
        kit.patterns.push(b);
        kit.morph = { enabled: true, targetPatternId: 'B1', position: 0.5 };

        const restored = fromToasterKitState(toToasterKitState(kit));
        expect(restored.morph).toEqual(kit.morph);
        expect(restored.patterns[1]?.tracks[0]?.steps[1]?.active).toBe(true);
        expect(restored.patterns[0]?.tracks[0]?.steps[1]?.active).toBe(false);

        const oldChunk = toToasterKitState(kit);
        delete (oldChunk.data.kit as Record<string, unknown>).morph;
        expect(fromToasterKitState(oldChunk).morph).toEqual(createDefaultKit().morph);
    });

    it('disables invalid, stale, and self targets and repairs a non-finite position', () => {
        const kit = createDefaultKit();
        const chunk = toToasterKitState(kit);
        const storedKit = chunk.data.kit as Record<string, unknown>;
        storedKit.morph = { enabled: true, targetPatternId: 'missing', position: 'NaN' };
        expect(fromToasterKitState(chunk).morph).toEqual({ enabled: false, targetPatternId: null, position: 0 });

        storedKit.morph = { enabled: true, targetPatternId: 'A1', position: 0.8 };
        expect(fromToasterKitState(chunk).morph).toEqual({ enabled: false, targetPatternId: 'A1', position: 0.8 });
    });
    it('round-trips the fields parameterValues cannot hold', () => {
        const kit = createDefaultKit();
        kit.name = 'Sourdough Breaks';
        kit.pads[3]!.name = 'Rimshot';
        kit.pads[3]!.muted = true;
        kit.pads[3]!.engineType = 'rimshot';
        kit.pads[5]!.soloed = true;
        kit.patterns[0]!.tracks[3]!.steps[5]!.active = true;
        kit.patterns[0]!.tracks[3]!.steps[5]!.condition = 'fill';

        const restored = fromToasterKitState(toToasterKitState(kit));

        expect(restored.name).toBe('Sourdough Breaks');
        expect(restored.pads[3]?.name).toBe('Rimshot');
        expect(restored.pads[3]?.muted).toBe(true);
        expect(restored.pads[3]?.engineType).toBe('rimshot');
        expect(restored.pads[5]?.soloed).toBe(true);
        expect(restored.patterns[0]?.tracks[3]?.steps[5]?.active).toBe(true);
        expect(restored.patterns[0]?.tracks[3]?.steps[5]?.condition).toBe('fill');
        expect(restored.patterns[0]?.tracks[3]?.steps[4]?.active).toBe(false);
    });

    it('preserves the explicit fresh-insert choice and keeps an absent or unknown value legacy on re-save', () => {
        const fresh = createDefaultToasterDeviceState();
        expect(fresh.version).toBe(TOASTER_KIT_STATE_VERSION);
        expect(fromToasterKitState(fresh).voiceCalibration).toBe('balanced');
        const old = toToasterKitState(createDefaultKit());
        expect(toToasterKitState(fromToasterKitState(old)).data.kit).not.toHaveProperty('voiceCalibration');
        expect(fromToasterKitState(undefined)).not.toHaveProperty('voiceCalibration');
        const unknown = { version: old.version, data: { kit: { voiceCalibration: 'another-mode' } } };
        expect(toToasterKitState(fromToasterKitState(unknown)).data.kit).not.toHaveProperty('voiceCalibration');
    });

    it('calibrates Plain Bread accents only when authoring a new kit', () => {
        const fresh = fromToasterKitState(createDefaultToasterDeviceState());
        expect(fresh.pads.slice(0, 6).map((pad) => pad.volume)).toEqual([0.475, 0.641, 0.514, 0.514, 0.589, 0.641]);
        expect(fresh.pads.slice(6, 14).map((pad) => pad.volume)).toEqual(Array(8).fill(0.8));
        expect(fresh.pads[14]?.name).toBe('FM Block');
        expect(fresh.pads[14]?.volume).toBeCloseTo(0.12, 10);
        expect(fresh.pads[15]?.name).toBe('FM Bell');
        expect(fresh.pads[15]?.volume).toBeCloseTo(0.208, 10);
        expect(fromToasterKitState(undefined).pads[0]?.volume).toBe(0.8);
        expect(
            fromToasterKitState(undefined)
                .pads.slice(14)
                .map((pad) => pad.volume)
        ).toEqual([0.8, 0.8]);

        const old = fromToasterKitState({
            version: 1,
            data: { kit: { name: 'Plain Bread', masterGain: 1, pads: [{ volume: 0.74 }] } },
        });
        const restored = fromToasterKitState(toToasterKitState(old));
        expect(restored.masterGain).toBe(1);
        expect(restored.pads.slice(14).map((pad) => pad.volume)).toEqual([0.8, 0.8]);
        expect(restored.pads.slice(0, 6).map((pad) => pad.volume)).toEqual([0.74, 0.8, 0.8, 0.8, 0.8, 0.8]);
    });

    it('round-trips named modal voicing and preserves its absence on re-save for legacy pads and locks', () => {
        const kit = fromToasterKitState(createDefaultToasterDeviceState());
        kit.pads[0]!.engineType = 'modal-bongo';
        kit.patterns[0]!.tracks[0]!.steps[0]!.soundLock = 'modal-metal';
        const named = toToasterKitState(kit);
        const restored = fromToasterKitState(named);
        expect(restored.modalVoicing).toBe('named');
        expect(toToasterKitState(restored)).toStrictEqual(named);

        delete kit.modalVoicing;
        const legacy = toToasterKitState(kit);
        const restoredLegacy = fromToasterKitState(legacy);
        expect(restoredLegacy).not.toHaveProperty('modalVoicing');
        expect(restoredLegacy.pads[0]?.engineType).toBe('modal-bongo');
        expect(restoredLegacy.patterns[0]?.tracks[0]?.steps[0]?.soundLock).toBe('modal-metal');
        expect(toToasterKitState(restoredLegacy)).toStrictEqual(legacy);

        restoredLegacy.pads[0]!.decay = 0.25;
        const edited = fromToasterKitState(toToasterKitState(restoredLegacy));
        expect(edited).not.toHaveProperty('modalVoicing');
        expect(edited.pads[0]?.decay).toBe(0.25);
    });

    it.each([true, 1, null, 'future-mode'])('ignores a modal voicing marker of %j', (marker) => {
        const chunk = toToasterKitState(createDefaultKit());
        (chunk.data.kit as Record<string, unknown>).modalVoicing = marker;
        expect(fromToasterKitState(chunk)).not.toHaveProperty('modalVoicing');
    });

    it.each([false, 1, null, 'true'])('keeps a percussion shaping marker of %j in legacy mode', (marker) => {
        const chunk = createDefaultToasterDeviceState();
        (chunk.data.kit as Record<string, unknown>).percussionShaping = marker;
        const restored = fromToasterKitState(chunk);
        expect(restored).not.toHaveProperty('percussionShaping');
        expect(restored.modalVoicing).toBe('named');
    });

    it('writes detached JSON wire values while retaining extra kit fields', () => {
        const extension = {
            omitted: undefined,
            nested: { kept: 3, nonFinite: Number.NaN },
            samples: [Number.POSITIVE_INFINITY, undefined, -0],
        };
        const kit = { ...createDefaultKit(), extension };
        const encoded = toToasterKitState(kit).data.kit;

        extension.nested.kept = 5;

        expect(encoded).toHaveProperty('extension', {
            nested: { kept: 3, nonFinite: null },
            samples: [null, null, 0],
        });
        expect(encoded).not.toHaveProperty('extension.omitted');
    });

    it('stamps the envelope version so a later reader can identify the payload', () => {
        expect(toToasterKitState(createDefaultKit()).version).toBe(TOASTER_KIT_STATE_VERSION);
    });

    it.each([
        [
            'a version this build does not know',
            { version: TOASTER_KIT_STATE_VERSION + 1, data: { kit: { name: 'X' } } },
        ],
        ['a chunk with no version', { data: { kit: { name: 'X' } } }],
        ['a chunk with no kit', { version: TOASTER_KIT_STATE_VERSION, data: {} }],
        ['a kit that is not a container', { version: TOASTER_KIT_STATE_VERSION, data: { kit: 'X' } }],
        ['a junk scalar', 7],
        ['null', null],
    ])('degrades %s to the default kit rather than throwing', (_label, chunk) => {
        const restored = fromToasterKitState(chunk);
        const fallback = createDefaultKit();

        expect(restored.name).toBe(fallback.name);
        expect(restored.pads).toHaveLength(fallback.pads.length);
        expect(restored.patterns[0]?.tracks[0]?.steps).toHaveLength(fallback.patterns[0]!.tracks[0]!.steps.length);
    });

    it('replaces only the malformed pad, keeping the good ones around it', () => {
        const kit = createDefaultKit();
        kit.pads[0]!.name = 'Kick';
        kit.pads[2]!.name = 'Snare';
        const chunk = toToasterKitState(kit);
        const storedKit = chunk.data.kit as Record<string, unknown>;
        (storedKit.pads as unknown[])[1] = 'not a pad';

        const restored = fromToasterKitState(chunk);

        expect(restored.pads[0]?.name).toBe('Kick');
        expect(restored.pads[1]?.name).toBe(createDefaultKit().pads[1]?.name);
        expect(restored.pads[2]?.name).toBe('Snare');
    });

    it('drops an activePatternId that names no surviving pattern', () => {
        const kit = createDefaultKit();
        const chunk = toToasterKitState(kit);
        (chunk.data.kit as Record<string, unknown>).activePatternId = 'B7';

        const restored = fromToasterKitState(chunk);

        // Left pointing at a pattern that is not there, the sequencer and the pattern
        // exporter both read `undefined` and silently play nothing.
        expect(restored.patterns.some((pattern) => pattern.id === restored.activePatternId)).toBe(true);
    });

    it('ignores a non-finite number rather than storing it in the kit', () => {
        const kit = createDefaultKit();
        const chunk = toToasterKitState(kit);
        (chunk.data.kit as Record<string, unknown>).swing = 'a lot';

        const restored = fromToasterKitState(chunk);

        expect(restored.swing).toBe(createDefaultKit().swing);
    });
});
