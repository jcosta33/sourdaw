import { describe, expect, it } from 'vitest';

import { type CrustFactoryPresetAction } from '../../events/crustAppActions';
import { applyCrustPresetMetadataToDeviceState } from '../../models/CrustPatch';
import { encodeCrustPresetParameters } from '../../useCases/crustParamBridge/encodeCrustPresetParameters';
import { getCrustFactoryPreset } from '../../useCases/crustPresets';
import {
    invertCrustFactoryPresetAction,
    isCrustFactoryPresetSessionEntry,
    validCrustFactoryPresetCapture,
} from '../crustFactoryPresetCapture';

function makeBasePayload(overrides: Record<string, unknown> = {}) {
    const ebu = getCrustFactoryPreset('broadcast-ebu');
    if (!ebu) {
        throw new Error('Expected broadcast-ebu preset');
    }
    const ebuParams = encodeCrustPresetParameters(ebu.patch);
    const beforeParams = { ...ebuParams, gain: 3 };
    return {
        deviceId: 'a',
        trackId: 'track-1',
        trackObjectId: 'obj-track-1',
        deviceObjectId: 'obj-device-a',
        deviceIds: ['a'],
        presetId: 'broadcast-ebu',
        before: beforeParams,
        after: ebuParams,
        ...overrides,
    };
}

describe('crustFactoryPresetCapture', () => {
    it('accepts legacy 8-key payloads without metadata', () => {
        const payload = makeBasePayload();
        expect(Object.keys(payload)).toHaveLength(8);
        expect(validCrustFactoryPresetCapture(payload)).toBe(true);
    });

    it('accepts valid 10-key payloads with matching preset metadata', () => {
        const payload = makeBasePayload({
            beforeMetadata: { presetName: null, streamingPreset: 'amazon' },
            afterMetadata: { presetName: 'Broadcast EBU R128', streamingPreset: 'ebu_r128' },
        });
        expect(Object.keys(payload)).toHaveLength(10);
        expect(validCrustFactoryPresetCapture(payload)).toBe(true);
    });

    it('rejects partial 9-key payloads and 11-key payloads', () => {
        const partial = makeBasePayload({
            afterMetadata: { presetName: 'Broadcast EBU R128', streamingPreset: 'ebu_r128' },
        });
        expect(Object.keys(partial)).toHaveLength(9);
        expect(validCrustFactoryPresetCapture(partial)).toBe(false);

        const extra = makeBasePayload({
            beforeMetadata: { presetName: null, streamingPreset: 'amazon' },
            afterMetadata: { presetName: 'Broadcast EBU R128', streamingPreset: 'ebu_r128' },
            extraKey: true,
        });
        expect(Object.keys(extra)).toHaveLength(11);
        expect(validCrustFactoryPresetCapture(extra)).toBe(false);
    });

    it('rejects undefined own-key metadata, blank presetName, and unknown streamingPreset', () => {
        expect(
            validCrustFactoryPresetCapture(
                makeBasePayload({
                    beforeMetadata: undefined,
                    afterMetadata: { presetName: 'Broadcast EBU R128', streamingPreset: 'ebu_r128' },
                })
            )
        ).toBe(false);

        expect(
            validCrustFactoryPresetCapture(
                makeBasePayload({
                    beforeMetadata: { presetName: '   ', streamingPreset: 'amazon' },
                    afterMetadata: { presetName: 'Broadcast EBU R128', streamingPreset: 'ebu_r128' },
                })
            )
        ).toBe(false);

        expect(
            validCrustFactoryPresetCapture(
                makeBasePayload({
                    beforeMetadata: { presetName: null, streamingPreset: 'bogus' },
                    afterMetadata: { presetName: 'Broadcast EBU R128', streamingPreset: 'ebu_r128' },
                })
            )
        ).toBe(false);
    });

    it('rejects mismatched preset and metadata direction', () => {
        const payload = makeBasePayload({
            beforeMetadata: { presetName: 'Broadcast EBU R128', streamingPreset: 'ebu_r128' },
            afterMetadata: { presetName: 'Loud Club', streamingPreset: 'spotify' },
        });
        expect(validCrustFactoryPresetCapture(payload)).toBe(false);
    });

    it('accepts a metadata-only drift repair session entry when numeric values already match', () => {
        const ebu = getCrustFactoryPreset('broadcast-ebu');
        if (!ebu) {
            throw new Error('Expected broadcast-ebu preset');
        }
        const ebuParams = encodeCrustPresetParameters(ebu.patch);
        const action: CrustFactoryPresetAction = {
            type: 'setCrustFactoryPreset',
            payload: makeBasePayload({
                before: ebuParams,
                after: ebuParams,
                beforeMetadata: { presetName: null, streamingPreset: 'youtube' },
                afterMetadata: { presetName: 'Broadcast EBU R128', streamingPreset: 'ebu_r128' },
            }) as CrustFactoryPresetAction['payload'],
        };
        const inverseAction = invertCrustFactoryPresetAction(action);
        expect(
            isCrustFactoryPresetSessionEntry({
                id: 'entry-1',
                label: 'Load Broadcast EBU R128',
                action,
                inverseAction,
                redoAction: action,
                timestamp: 1,
            })
        ).toBe(true);
    });

    it('applyCrustPresetMetadataToDeviceState leaves prior and prior.data unmutated', () => {
        const priorData = { disclosureTier: 'shape', sentinel: 'keep', presetName: 'Old Name' };
        const prior = { version: 1, data: priorData };
        const result = applyCrustPresetMetadataToDeviceState(prior, {
            presetName: null,
            streamingPreset: 'ebu_r128',
        });
        expect(result).toEqual({
            status: 'ok',
            deviceState: {
                version: 1,
                data: { disclosureTier: 'shape', sentinel: 'keep', streamingPreset: 'ebu_r128' },
            },
        });
        expect(prior).toEqual({
            version: 1,
            data: { disclosureTier: 'shape', sentinel: 'keep', presetName: 'Old Name' },
        });
        expect(prior.data).toBe(priorData);
    });
});
