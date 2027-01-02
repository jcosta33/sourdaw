import { describe, expect, it, vi, beforeEach } from 'vitest';

import { type SoundPreset } from '../../../models/SoundPreset';
import { compileLoadPresetActions } from '../compileLoadPresetActions';
import { matchesMaterializedPresetDevices } from '../matchesMaterializedPresetDevices';

const mocks = vi.hoisted(() => ({
    captureProjectRevision: vi.fn(() => 'project-1'),
    getFactoryPresets: vi.fn(),
    getTrackStoreState: vi.fn(),
    getUserPresets: vi.fn(),
}));
const injectedWithheldDeviceTypes = vi.hoisted(() => new Set<string>());

vi.mock('#/infra/release/deviceReleaseAdmission', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/release/deviceReleaseAdmission')>();

    return {
        ...actual,
        findWithheldDeviceType: (devices: ReadonlyArray<{ type: string }>) =>
            devices.find(({ type }) => injectedWithheldDeviceTypes.has(type))?.type ??
            actual.findWithheldDeviceType(devices),
        isDeviceReleaseAdmitted: (type: string) =>
            !injectedWithheldDeviceTypes.has(type) && actual.isDeviceReleaseAdmitted(type),
    };
});

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectRevision: mocks.captureProjectRevision,
    captureProjectRootIdentity: vi.fn(() => 'fixture-root'),
    getCrdtDoc: vi.fn(),
}));

vi.mock('../../getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../soundPresetLibrary', () => ({
    getFactoryPresets: mocks.getFactoryPresets,
}));

vi.mock('../presetStorage/getUserPresets', () => ({
    getUserPresets: mocks.getUserPresets,
}));

function preset(overrides: Partial<SoundPreset> = {}): SoundPreset {
    return {
        id: 'preset-1',
        name: 'Glass Pad',
        category: 'pad',
        description: '',
        trackKind: 'midi',
        devices: [{ type: 'builtin-synth', name: 'Poly', parameterValues: { resonance: 0.3, cutoff: 0.6 } }],
        tags: [],
        author: 'test',
        isFactory: true,
        ...overrides,
    };
}

describe('compileLoadPresetActions', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        injectedWithheldDeviceTypes.clear();
        mocks.getFactoryPresets.mockReturnValue([preset()]);
        mocks.getUserPresets.mockReturnValue([]);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 'track-1',
                    kind: 'midi',
                    frozen: false,
                    devices: [{ id: 'old-device', type: 'builtin-synth', parameterValues: { cutoff: 0.2 } }],
                },
            ],
        });
    });

    it('materializes an exact catalog-owned replacement for an existing track', () => {
        const plan = compileLoadPresetActions({ presetId: 'preset-1', trackId: 'track-1' });

        expect(plan).not.toBeNull();
        expect(plan?.actions).toHaveLength(1);
        expect(plan?.actions[0]).toMatchObject({
            type: 'loadPreset',
            payload: {
                presetId: 'preset-1',
                trackId: 'track-1',
                expectedProjectRevision: 'project-1',
                expectedFrozen: false,
                expectedBefore: {
                    id: 'track-1',
                    kind: 'midi',
                    devices: [{ id: 'old-device', type: 'builtin-synth', parameterIds: ['cutoff'] }],
                },
                devices: [
                    {
                        name: 'Poly',
                        type: 'builtin-synth',
                        bypassed: false,
                        parameterValues: { cutoff: 0.6, resonance: 0.3 },
                    },
                ],
            },
        });
    });

    describe('track name following the loaded preset', () => {
        function withTrackName(name: string | undefined, kind: 'midi' | 'audio' = 'midi'): void {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 'track-1', kind, name, frozen: false, devices: [] }],
            });
        }

        it.each(['Dark Pulse', 'MIDI', 'MIDI 3', 'MIDI 12'])(
            'emits a guarded rename after the load while the name %s is automatic',
            (name) => {
                mocks.getFactoryPresets.mockReturnValue([preset(), preset({ id: 'dark', name: 'Dark Pulse' })]);
                withTrackName(name);

                const plan = compileLoadPresetActions({ presetId: 'preset-1', trackId: 'track-1' });

                expect(plan?.actions.map((action) => action.type)).toEqual(['loadPreset', 'renameTrack']);
                expect(plan?.actions[1]).toEqual({
                    type: 'renameTrack',
                    payload: { trackId: 'track-1', name: 'Glass Pad', expectedName: name },
                });
            }
        );

        it.each(['My Lead', 'Dark Pulse', 'Audio drums', 'Audio 12', 'Bus 1'])(
            'emits no rename after a user rename to %s',
            (name) => {
                withTrackName(name);

                const plan = compileLoadPresetActions({ presetId: 'preset-1', trackId: 'track-1' });

                expect(plan?.actions.map((action) => action.type)).toEqual(['loadPreset']);
            }
        );

        it('treats a preset name of another track kind as a user name', () => {
            mocks.getFactoryPresets.mockReturnValue([
                preset(),
                preset({ id: 'bass', name: 'Bass Line', trackKind: 'audio' }),
            ]);
            withTrackName('Bass Line', 'midi');

            const plan = compileLoadPresetActions({ presetId: 'preset-1', trackId: 'track-1' });

            expect(plan?.actions.map((action) => action.type)).toEqual(['loadPreset']);
        });

        it('emits no rename when the name already equals the new preset name', () => {
            withTrackName('Glass Pad');

            const plan = compileLoadPresetActions({ presetId: 'preset-1', trackId: 'track-1' });

            expect(plan?.actions.map((action) => action.type)).toEqual(['loadPreset']);
        });
    });

    it('compiles a new track and preset replacement as one command batch with matching planned topology', () => {
        const plan = compileLoadPresetActions({ presetId: 'preset-1' });

        expect(plan?.actions).toHaveLength(2);
        const add = plan?.actions[0];
        const load = plan?.actions[1];
        expect(add).toMatchObject({ type: 'addTrack', payload: { kind: 'midi', name: 'Glass Pad' } });
        expect(load).toMatchObject({ type: 'loadPreset', payload: { presetId: 'preset-1', expectedFrozen: false } });
        if (add?.type !== 'addTrack' || load?.type !== 'loadPreset') {
            throw new Error('Preset compiler did not emit the expected batch');
        }
        expect(load.payload.trackId).toBe(add.payload.id);
        expect(load.payload.expectedBefore.devices).toEqual([
            { id: add.payload.initialDeviceId, type: 'builtin-synth', parameterIds: [] },
        ]);
        expect(load.payload.expectedProjectRevision).toBeUndefined();
    });

    it('rejects an ambiguous catalog identity before it can become a project command', () => {
        mocks.getUserPresets.mockReturnValue([preset({ name: 'Shadow copy' })]);

        expect(compileLoadPresetActions({ presetId: 'preset-1', trackId: 'track-1' })).toBeNull();
    });

    it('loads and verifies a Grand Boule preset', () => {
        const grandBoulePreset = preset({
            devices: [{ type: 'grand-boule', name: 'Grand Boule', parameterValues: {} }],
        });
        mocks.getFactoryPresets.mockReturnValue([grandBoulePreset]);

        expect(compileLoadPresetActions({ presetId: 'preset-1', trackId: 'track-1' })).not.toBeNull();
        expect(
            matchesMaterializedPresetDevices(grandBoulePreset, [
                {
                    id: 'preset-device-1',
                    name: 'Grand Boule',
                    type: 'grand-boule',
                    bypassed: false,
                    parameterValues: {},
                },
            ])
        ).toBe(true);
    });

    it('rejects a preset containing a device withheld from release', () => {
        injectedWithheldDeviceTypes.add('test-withheld-device');
        const withheldPreset = preset({
            devices: [{ type: 'test-withheld-device', name: 'Withheld test device', parameterValues: {} }],
        });
        mocks.getFactoryPresets.mockReturnValue([withheldPreset]);

        expect(compileLoadPresetActions({ presetId: 'preset-1', trackId: 'track-1' })).toBeNull();
        expect(
            matchesMaterializedPresetDevices(withheldPreset, [
                {
                    id: 'preset-device-1',
                    name: 'Withheld test device',
                    type: 'test-withheld-device',
                    bypassed: false,
                    parameterValues: {},
                },
            ])
        ).toBe(false);
    });

    it('rejects a caller snapshot with a missing or extra parameter before the handler writes', () => {
        const expected = preset();
        expect(
            matchesMaterializedPresetDevices(expected, [
                {
                    id: 'preset-device-1',
                    name: 'Poly',
                    type: 'builtin-synth',
                    bypassed: false,
                    parameterValues: { cutoff: 0.6 },
                },
            ])
        ).toBe(false);
    });
});
