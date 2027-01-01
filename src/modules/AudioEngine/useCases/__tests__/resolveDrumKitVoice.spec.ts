import { describe, expect, it, vi } from 'vitest';

import { dbToGain } from '#/utils/audioLevelLaw';

import { resolveDrumKitVoice } from '../resolveDrumKitVoice';

const drumDevices = [{ type: 'builtin-drum-kit', parameterValues: { kit: 2, level: -6 } }];
const definitionKit = { id: 'definition-kit' };
const factoryKit = { id: 'factory-kit' };

describe('resolveDrumKitVoice', () => {
    it('reads the drum gain without resolving either voice when the track does not receive notes on a drum kit', () => {
        const getDrumKitDefByIndex = vi.fn(() => definitionKit);
        const resolveFactoryKit = vi.fn(() => factoryKit);

        const result = resolveDrumKitVoice({
            devices: drumDevices,
            receivesOnDrumKit: false,
            getDrumKitDefByIndex,
            resolveFactoryKit,
        });

        expect(getDrumKitDefByIndex).not.toHaveBeenCalled();
        expect(resolveFactoryKit).not.toHaveBeenCalled();
        expect(result).toEqual({ kitDef: null, drumKit: null, gain: dbToGain(-6) });
    });

    it('lets the dedicated definition win and never resolves the factory kit', () => {
        const getDrumKitDefByIndex = vi.fn(() => definitionKit);
        const resolveFactoryKit = vi.fn(() => factoryKit);

        const result = resolveDrumKitVoice({
            devices: drumDevices,
            receivesOnDrumKit: true,
            getDrumKitDefByIndex,
            resolveFactoryKit,
        });

        expect(getDrumKitDefByIndex).toHaveBeenCalledWith(2);
        expect(resolveFactoryKit).not.toHaveBeenCalled();
        expect(result.kitDef).toBe(definitionKit);
        expect(result.drumKit).toBeNull();
        expect(result.gain).toBe(dbToGain(-6));
    });

    it('falls back to the factory kit when the dedicated definition is null', () => {
        const getDrumKitDefByIndex = vi.fn(() => null);
        const resolveFactoryKit = vi.fn(() => factoryKit);

        const result = resolveDrumKitVoice({
            devices: drumDevices,
            receivesOnDrumKit: true,
            getDrumKitDefByIndex,
            resolveFactoryKit,
        });

        expect(getDrumKitDefByIndex).toHaveBeenCalledWith(2);
        expect(resolveFactoryKit).toHaveBeenCalledWith(drumDevices);
        expect(result.kitDef).toBeNull();
        expect(result.drumKit).toBe(factoryKit);
        expect(result.gain).toBe(dbToGain(-6));
    });

    it('falls back to the factory kit when the dedicated definition lookup returns undefined', () => {
        const getDrumKitDefByIndex = vi.fn((): typeof definitionKit | undefined => undefined);
        const resolveFactoryKit = vi.fn(() => factoryKit);

        const result = resolveDrumKitVoice({
            devices: drumDevices,
            receivesOnDrumKit: true,
            getDrumKitDefByIndex,
            resolveFactoryKit,
        });

        expect(getDrumKitDefByIndex).toHaveBeenCalledWith(2);
        expect(resolveFactoryKit).toHaveBeenCalledWith(drumDevices);
        expect(result.kitDef).toBeNull();
        expect(result.drumKit).toBe(factoryKit);
        expect(result.gain).toBe(dbToGain(-6));
    });

    it('returns no voice when both lookups find none, keeping the drum gain', () => {
        const getDrumKitDefByIndex = vi.fn(() => null);
        const resolveFactoryKit = vi.fn(() => null);

        const result = resolveDrumKitVoice({
            devices: drumDevices,
            receivesOnDrumKit: true,
            getDrumKitDefByIndex,
            resolveFactoryKit,
        });

        expect(result).toEqual({ kitDef: null, drumKit: null, gain: dbToGain(-6) });
    });
});
