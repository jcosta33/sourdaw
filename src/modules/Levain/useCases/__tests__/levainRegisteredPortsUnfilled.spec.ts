import { describe, expect, it } from 'vitest';

import { getLevainDeviceStateProjectAccess } from '../../stores/levainDeviceStateProjectAccess';
import { configuredLevainZoneTableBuilder } from '../configureLevainZoneTableBuilder';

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
});
