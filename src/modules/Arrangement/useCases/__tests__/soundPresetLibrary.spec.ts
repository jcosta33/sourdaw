import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { getFermenterFactoryPresets } from '#/modules/Fermenter/useCases';

import { getPluginById } from '../../models/DeviceParameter';
import { type DevicePreset, type SoundPreset } from '../../models/SoundPreset';
import { getFactoryPresets } from '../soundPresetLibrary';

registerDeviceEnginePorts();

// Fermenter reads these macro slots through its own patch bridge while its
// descriptor declares no macro parameters.
const FERMENTER_OWNER_READ_MACRO_IDS = new Set([
    'macro0',
    'macro1',
    'macro2',
    'macro3',
    'macro4',
    'macro5',
    'macro6',
    'macro7',
]);

function findUndeclaredParameterIds(presets: readonly SoundPreset[]): string[] {
    const failures: string[] = [];

    for (const preset of presets) {
        for (const device of preset.devices) {
            const descriptor = getPluginById(device.type);
            if (descriptor === undefined) {
                continue;
            }

            const declaredIds = new Set(descriptor.parameters.map((parameter) => parameter.id));
            for (const parameterId of Object.keys(device.parameterValues)) {
                if (declaredIds.has(parameterId)) {
                    continue;
                }
                if (device.type === 'fermenter' && FERMENTER_OWNER_READ_MACRO_IDS.has(parameterId)) {
                    continue;
                }

                failures.push(`${preset.id} / ${device.name} (${device.type}) / ${parameterId}`);
            }
        }
    }

    return failures;
}

function makePresetFixture(id: string, ...devices: DevicePreset[]): SoundPreset {
    return {
        id,
        name: id,
        category: 'fx',
        description: 'Synthetic fixture for the descriptor parameter guard',
        trackKind: 'midi',
        devices,
        tags: [],
        author: 'Fixture',
        isFactory: true,
    };
}

describe('soundPresetLibrary', () => {
    it('should export getFactoryPresets', () => {
        expect(typeof getFactoryPresets).toBe('function');
    });

    it('should include every Fermenter factory preset from the Fermenter use-case contract', () => {
        const fermenter_presets = getFermenterFactoryPresets();
        const factory_preset_ids = new Set(getFactoryPresets().map((preset) => preset.id));

        expect(fermenter_presets.length).toBeGreaterThan(0);
        expect(fermenter_presets.every((preset) => factory_preset_ids.has(preset.id))).toBe(true);
    });

    it('lists every preset id exactly once — drum kits included once, not twice (audit M-020)', () => {
        const idCounts = new Map<string, number>();
        for (const preset of getFactoryPresets()) {
            idCounts.set(preset.id, (idCounts.get(preset.id) ?? 0) + 1);
        }

        const duplicatedIds = [...idCounts.entries()]
            .filter(([, count]) => count > 1)
            .map(([id]) => id)
            .sort();
        expect(duplicatedIds).toEqual([]);

        // Presence pin: a dedupe that dropped the drum kits outright would also
        // be a defect, so each kit must appear exactly once.
        const drumKitIds = [
            'factory-drumkit-808',
            'factory-drumkit-analog',
            'factory-drumkit-electronic',
            'factory-drumkit-acoustic',
        ];
        for (const id of drumKitIds) {
            expect(idCounts.get(id)).toBe(1);
        }
    });

    it('returns a stable array reference on repeat calls within the same platform', () => {
        const first = getFactoryPresets();
        const second = getFactoryPresets();

        expect(second).toBe(first);
    });

    it('includes the Grand Boule factory preset', () => {
        expect(getFactoryPresets().some(({ id }) => id === 'grand-boule-default')).toBe(true);
    });

    it('stores no parameter value outside its device descriptor declared range', () => {
        // Loading clamps to the declared range, so an out-of-range stored value
        // is silently replaced by the nearest bound and never delivers its name.
        const outOfRange: string[] = [];
        for (const preset of getFactoryPresets()) {
            for (const device of preset.devices) {
                const descriptor = getPluginById(device.type);
                for (const [parameterId, value] of Object.entries(device.parameterValues)) {
                    const declared = descriptor?.parameters.find((parameter) => parameter.id === parameterId);
                    if (declared && (value < declared.minValue || value > declared.maxValue)) {
                        outOfRange.push(
                            `${preset.id} / ${device.type} / ${parameterId} = ${value} outside ${declared.minValue}..${declared.maxValue}`
                        );
                    }
                }
            }
        }
        expect(outOfRange).toEqual([]);
    });
});

describe('factory preset parameter descriptor guard', () => {
    it('refuses an undeclared parameter id on a descriptor-backed device', () => {
        const preset = makePresetFixture('reverb-typo', {
            type: 'builtin-reverb',
            name: 'Reverb',
            parameterValues: { 'rev-decay': 2, 'rev-decayy': 2 },
        });

        expect(findUndeclaredParameterIds([preset])).toEqual(['reverb-typo / Reverb (builtin-reverb) / rev-decayy']);
    });

    it('allows declared parameter ids and the Fermenter owner-read macro slots', () => {
        const reverb = makePresetFixture('reverb-declared', {
            type: 'builtin-reverb',
            name: 'Reverb',
            parameterValues: { 'rev-decay': 2, 'rev-mix': 0.3 },
        });
        const fermenter = makePresetFixture('fermenter-macros', {
            type: 'fermenter',
            name: 'Fermenter',
            parameterValues: {
                oscLevel: 0.8,
                macro0: 0,
                macro1: 0,
                macro2: 0,
                macro3: 0,
                macro4: 0,
                macro5: 0,
                macro6: 0,
                macro7: 0,
            },
        });

        expect(findUndeclaredParameterIds([reverb, fermenter])).toEqual([]);
    });

    it('skips a device whose type has no descriptor', () => {
        const preset = makePresetFixture('unregistered-device', {
            type: 'builtin-not-a-plugin',
            name: 'Unregistered',
            parameterValues: { anything: 1 },
        });

        expect(getPluginById('builtin-not-a-plugin')).toBeUndefined();
        expect(findUndeclaredParameterIds([preset])).toEqual([]);
    });

    it('keeps the Fermenter macro allowlist exact and scoped to Fermenter', () => {
        const macro8 = makePresetFixture('fermenter-macro8', {
            type: 'fermenter',
            name: 'Fermenter',
            parameterValues: { oscLevel: 0.8, macro8: 0 },
        });
        const typo = makePresetFixture('fermenter-typo', {
            type: 'fermenter',
            name: 'Fermenter',
            parameterValues: { oscLevl: 0.8 },
        });
        const otherDevice = makePresetFixture('reverb-macro', {
            type: 'builtin-reverb',
            name: 'Reverb',
            parameterValues: { 'rev-decay': 2, macro0: 0 },
        });

        expect(findUndeclaredParameterIds([macro8, typo, otherDevice])).toEqual([
            'fermenter-macro8 / Fermenter (fermenter) / macro8',
            'fermenter-typo / Fermenter (fermenter) / oscLevl',
            'reverb-macro / Reverb (builtin-reverb) / macro0',
        ]);
    });

    it('reports an undeclared parameter id on a later device of a multi-device preset', () => {
        const preset = makePresetFixture(
            'multi-device',
            {
                type: 'builtin-reverb',
                name: 'First Reverb',
                parameterValues: { 'rev-decay': 2 },
            },
            {
                type: 'builtin-reverb',
                name: 'Second Reverb',
                parameterValues: { 'rev-decay': 2, 'rev-decayy': 2 },
            }
        );

        expect(findUndeclaredParameterIds([preset])).toEqual([
            'multi-device / Second Reverb (builtin-reverb) / rev-decayy',
        ]);
    });

    it('resolves a legacy device type through getPluginById', () => {
        const preset = makePresetFixture('legacy-drum-kit', {
            type: 'drum-kit',
            name: 'Legacy Drum Kit',
            parameterValues: { level: 0.8, kit: 0 },
        });

        expect(getPluginById('drum-kit')).toBeDefined();
        expect(findUndeclaredParameterIds([preset])).toEqual(['legacy-drum-kit / Legacy Drum Kit (drum-kit) / kit']);
    });
});

describe('getFactoryPresets platform cache', () => {
    beforeEach(() => {
        vi.resetModules();
    });

    afterEach(() => {
        const bridgeKey = 'sourdaw';
        const windowRecord = globalThis.window as unknown as Record<string, unknown>;
        if (bridgeKey in windowRecord) {
            delete windowRecord[bridgeKey];
        }
    });

    it('rebuilds the cache with native-only presets when the runtime switches to desktop', async () => {
        const { getFactoryPresets: freshGetFactoryPresets } = await import('../soundPresetLibrary');
        const { registerDeviceEnginePorts: registerFreshDeviceEnginePorts } =
            await import('#/app/registerDeviceEnginePorts');
        registerFreshDeviceEnginePorts();

        // Web platform (no desktop bridge): builds and caches the web catalogue.
        const webPresets = freshGetFactoryPresets();

        // Switch the runtime to native — the cached platform key no longer
        // matches, so the catalogue must be rebuilt.
        (globalThis.window as unknown as Record<string, unknown>).sourdaw = {};
        const nativePresets = freshGetFactoryPresets();

        // Native rebuild invalidates the web cache entry, producing a fresh array.
        expect(nativePresets).not.toBe(webPresets);
        const webPresetIds = new Set(webPresets.map((preset) => preset.id));
        const nativePresetIds = nativePresets.map((preset) => preset.id);

        // Release admission is runtime-independent, but platform capability is
        // not: Crumbs can acquire samples only through the desktop bridge, so
        // its sampler shortcut is the one native-only catalogue entry.
        expect(nativePresetIds.filter((id) => !webPresetIds.has(id))).toEqual(['sampler-default']);
        expect(webPresets.every(({ id }) => nativePresetIds.includes(id))).toBe(true);
    });

    it('keeps factory preset parameter ids declared or in the named Fermenter owner-read macro set', async () => {
        const { getFactoryPresets: freshGetFactoryPresets } = await import('../soundPresetLibrary');
        const { registerDeviceEnginePorts: registerFreshDeviceEnginePorts } =
            await import('#/app/registerDeviceEnginePorts');
        registerFreshDeviceEnginePorts();

        const webPresets = freshGetFactoryPresets();
        (globalThis.window as unknown as Record<string, unknown>).sourdaw = {};
        const nativePresets = freshGetFactoryPresets();

        const webPresetIds = new Set(webPresets.map((preset) => preset.id));
        const nativeOnlyPresets = nativePresets.filter((preset) => !webPresetIds.has(preset.id));
        const factoryPresets = [...webPresets, ...nativeOnlyPresets];

        expect(factoryPresets.some((preset) => preset.id === 'sampler-default')).toBe(true);
        expect(factoryPresets.some((preset) => preset.devices.some((device) => device.type === 'fermenter'))).toBe(
            true
        );

        const undeclaredParameterIds = findUndeclaredParameterIds(factoryPresets);
        expect(
            undeclaredParameterIds,
            'every stored factory preset parameter id must be declared by its device descriptor, except Fermenter owner-read macro slots'
        ).toEqual([]);
    });
});
