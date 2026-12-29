import { describe, expect, it } from 'vitest';

import { type GlutenFactoryPresetAction, type GlutenFactoryPresetMetadata } from '../../events/glutenAppActions';
import { encodeGlutenPresetParameters } from '../../useCases/glutenParamBridge/encodeGlutenPresetParameters';
import { getGlutenFactoryPreset } from '../../useCases/getGlutenFactoryPreset';
import {
    invertGlutenFactoryPresetAction,
    isGlutenFactoryPresetSessionEntry,
    validGlutenFactoryPresetCapture,
} from '../glutenFactoryPresetCapture';

function presetParameters(presetId: string): Record<string, number> {
    const preset = getGlutenFactoryPreset(presetId);
    if (!preset) {
        throw new Error(`Expected Gluten factory preset ${presetId}`);
    }
    const encoded = encodeGlutenPresetParameters(preset.patch);
    if (!encoded) {
        throw new Error(`Expected encodable parameters for ${presetId}`);
    }
    return encoded;
}

function makePayload(
    overrides: Partial<GlutenFactoryPresetAction['payload']> = {}
): GlutenFactoryPresetAction['payload'] {
    const gentle = presetParameters('glue-gentle');
    return {
        deviceId: 'a',
        trackId: 'track-1',
        deviceIds: ['a'],
        presetId: 'glue-gentle',
        before: { ...gentle, threshold: -15 },
        after: gentle,
        ...overrides,
    };
}

function makeUnknownPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { ...makePayload(), ...overrides };
}

describe('glutenFactoryPresetCapture preset metadata', () => {
    it('accepts legacy 6-key payloads without metadata', () => {
        const payload = makePayload();
        expect(Object.keys(payload)).toHaveLength(6);
        expect(validGlutenFactoryPresetCapture(payload)).toBe(true);
    });

    it('accepts 8-key payloads carrying before and after preset metadata', () => {
        const payload = makePayload({
            before: presetParameters('glue-bus'),
            after: presetParameters('glue-gentle'),
            beforeMetadata: { presetName: 'Bus Glue' },
            afterMetadata: { presetName: 'Gentle Glue' },
        });
        expect(Object.keys(payload)).toHaveLength(8);
        expect(validGlutenFactoryPresetCapture(payload)).toBe(true);
    });

    it('rejects partial 7-key payloads, own-key undefined metadata and extra payload keys', () => {
        const onlyBefore = makeUnknownPayload({ beforeMetadata: { presetName: 'Bus Glue' } });
        expect(Object.keys(onlyBefore)).toHaveLength(7);
        expect(validGlutenFactoryPresetCapture(onlyBefore)).toBe(false);

        const onlyAfter = makeUnknownPayload({ afterMetadata: { presetName: 'Gentle Glue' } });
        expect(Object.keys(onlyAfter)).toHaveLength(7);
        expect(validGlutenFactoryPresetCapture(onlyAfter)).toBe(false);

        const undefinedBefore = makeUnknownPayload({
            beforeMetadata: undefined,
            afterMetadata: { presetName: 'Gentle Glue' },
        });
        expect(validGlutenFactoryPresetCapture(undefinedBefore)).toBe(false);

        const extraKey = makeUnknownPayload({
            beforeMetadata: { presetName: 'Bus Glue' },
            afterMetadata: { presetName: 'Gentle Glue' },
            extra: true,
        });
        expect(Object.keys(extraKey)).toHaveLength(9);
        expect(validGlutenFactoryPresetCapture(extraKey)).toBe(false);
    });

    it('rejects blank, non-string or multi-key metadata snapshots', () => {
        const afterMetadata: GlutenFactoryPresetMetadata = { presetName: 'Gentle Glue' };
        expect(
            validGlutenFactoryPresetCapture(
                makeUnknownPayload({ beforeMetadata: { presetName: '   ' }, afterMetadata })
            )
        ).toBe(false);
        expect(
            validGlutenFactoryPresetCapture(
                makeUnknownPayload({ beforeMetadata: { presetName: 5 }, afterMetadata })
            )
        ).toBe(false);
        expect(
            validGlutenFactoryPresetCapture(
                makeUnknownPayload({
                    beforeMetadata: { presetName: null, streamingPreset: 'spotify' },
                    afterMetadata,
                })
            )
        ).toBe(false);
    });

    it('rejects preset metadata that disagrees with the preset matching the parameters', () => {
        const drift = makePayload({
            before: presetParameters('glue-tight'),
            beforeMetadata: { presetName: 'Bus Glue' },
            afterMetadata: { presetName: 'Bus Glue' },
        });
        expect(validGlutenFactoryPresetCapture(drift)).toBe(false);
    });

    it('inverts before and after metadata together with parameter footprints', () => {
        const action: GlutenFactoryPresetAction = {
            type: 'setGlutenFactoryPreset',
            payload: makePayload({
                before: presetParameters('glue-bus'),
                after: presetParameters('glue-gentle'),
                beforeMetadata: { presetName: 'Bus Glue' },
                afterMetadata: { presetName: 'Gentle Glue' },
            }),
        };

        const inverted = invertGlutenFactoryPresetAction(action);

        expect(inverted.payload.before).toEqual(action.payload.after);
        expect(inverted.payload.after).toEqual(action.payload.before);
        expect(inverted.payload.beforeMetadata).toEqual({ presetName: 'Gentle Glue' });
        expect(inverted.payload.afterMetadata).toEqual({ presetName: 'Bus Glue' });
    });

    it('treats Bus Glue over equal Init values as a real session change when metadata differs', () => {
        const busGlue = presetParameters('glue-bus');
        const action: GlutenFactoryPresetAction = {
            type: 'setGlutenFactoryPreset',
            payload: {
                ...makePayload({ presetId: 'glue-bus', before: busGlue, after: busGlue }),
                beforeMetadata: { presetName: null },
                afterMetadata: { presetName: 'Bus Glue' },
            },
        };

        expect(action.payload.before).toEqual(action.payload.after);
        expect(
            isGlutenFactoryPresetSessionEntry({
                id: 'entry-bus-over-init',
                action,
                inverseAction: invertGlutenFactoryPresetAction(action),
                redoAction: action,
            })
        ).toBe(true);
    });

    it('rejects session entries with no metadata or numeric change, wrong direction or tampered inverse', () => {
        const busGlue = presetParameters('glue-bus');
        const unchanged: GlutenFactoryPresetAction = {
            type: 'setGlutenFactoryPreset',
            payload: makePayload({
                presetId: 'glue-bus',
                before: busGlue,
                after: busGlue,
                beforeMetadata: { presetName: 'Bus Glue' },
                afterMetadata: { presetName: 'Bus Glue' },
            }),
        };
        expect(
            isGlutenFactoryPresetSessionEntry({
                action: unchanged,
                inverseAction: invertGlutenFactoryPresetAction(unchanged),
                redoAction: unchanged,
            })
        ).toBe(false);

        const action: GlutenFactoryPresetAction = {
            type: 'setGlutenFactoryPreset',
            payload: makePayload({
                before: busGlue,
                beforeMetadata: { presetName: 'Bus Glue' },
                afterMetadata: { presetName: 'Gentle Glue' },
            }),
        };
        const tamperedInverse: GlutenFactoryPresetAction = {
            ...action,
            payload: { ...invertGlutenFactoryPresetAction(action).payload, beforeMetadata: { presetName: null } },
        };
        expect(
            isGlutenFactoryPresetSessionEntry({
                action,
                inverseAction: tamperedInverse,
                redoAction: action,
            })
        ).toBe(false);

        const mismatchedDirection: GlutenFactoryPresetAction = {
            ...action,
            payload: { ...action.payload, afterMetadata: { presetName: 'Tight Bus' } },
        };
        expect(
            isGlutenFactoryPresetSessionEntry({
                action: mismatchedDirection,
                inverseAction: invertGlutenFactoryPresetAction(mismatchedDirection),
                redoAction: mismatchedDirection,
            })
        ).toBe(false);
    });
});
