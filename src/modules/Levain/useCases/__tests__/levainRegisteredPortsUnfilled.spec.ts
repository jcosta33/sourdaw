import { describe, expect, it, vi } from 'vitest';

import { configuredLevainZoneTableBuilder } from '../../ports/configureLevainZoneTableBuilder';
import { getLevainDeviceStateProjectAccess } from '../../stores/levainDeviceStateProjectAccess';
import { coordinateLevainDeviceState } from '../coordinateLevainDeviceState';

import type { executeUserAppAction } from '#/modules/Command/useCases';

const mocks = vi.hoisted(() => ({
    execute: vi.fn<typeof executeUserAppAction>(),
    trackStore: {
        value: { tracks: [{ id: 'owner', devices: [{ id: 'a', type: 'levain', deviceState: undefined }] }] },
    },
}));
vi.mock('#/modules/Arrangement/stores', () => ({ trackStore: mocks.trackStore }));
vi.mock('#/modules/CrdtDocument/stores', () => ({ captureProjectIdentity: () => 'project-a' }));
vi.mock('#/modules/Command/useCases', () => ({ executeUserAppAction: mocks.execute }));

// Vitest gives this file a fresh module graph, so nothing has filled either port.
describe('Levain registered ports before the composition root fills them', () => {
    it('rejects a zone table build, naming the port and its registrar', async () => {
        await expect(
            configuredLevainZoneTableBuilder.build({ zones: [], numArticulations: 1, numMics: 1 })
        ).rejects.toThrow(
            'configuredLevainZoneTableBuilder.build: no zone table builder is registered; call configureLevainZoneTableBuilder() from wireModuleEventBuses() in src/app/bootstrap.ts'
        );
    });

    it('throws on a device-state project access read, naming the port and its registrar', () => {
        expect(() => getLevainDeviceStateProjectAccess()).toThrow(
            'getLevainDeviceStateProjectAccess: no project access is registered; call configureLevainDeviceStateProjectAccess() from initLevainDeviceStateProjectAccess() in src/app/initLevainDeviceStateProjectAccess.ts'
        );
    });

    it('writes nothing when the coordinator runs before project access is registered', () => {
        expect(() => coordinateLevainDeviceState('a', (prior) => prior)).toThrow(
            'getLevainDeviceStateProjectAccess: no project access is registered; call configureLevainDeviceStateProjectAccess() from initLevainDeviceStateProjectAccess() in src/app/initLevainDeviceStateProjectAccess.ts'
        );
        expect(mocks.execute).not.toHaveBeenCalled();
    });
});
