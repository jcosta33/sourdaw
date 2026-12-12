import { describe, expect, it, vi } from 'vitest';

import { copyDeviceState } from '../copyDeviceState';
import { setDeviceStateCopiers } from '../deviceStateCopiers';

const source = { id: 'source-device', type: 'yeast' };
const target = { id: 'target-device', type: 'yeast' };

// One file, one module graph: the unfilled port is observed before the case that fills it.
describe('copyDeviceState', () => {
    it('refuses to copy while the copier port is unfilled, naming the registrar', () => {
        expect(() => copyDeviceState(source, target)).toThrow(
            'copyDeviceState: device state copiers are not registered; call registerDeviceStateCopiers() from #/app/registerDeviceStateCopiers'
        );
    });

    it('runs the copier registered for the device type and returns its rollback', () => {
        const rollback = vi.fn();
        const copier = vi.fn(() => rollback);
        setDeviceStateCopiers({ yeast: copier });

        expect(copyDeviceState(source, target)).toBe(rollback);
        expect(copier).toHaveBeenCalledExactlyOnceWith('source-device', 'target-device');
    });

    it('returns null for a device type the filled port has no copier for', () => {
        expect(copyDeviceState({ id: 'a', type: 'synth' }, { id: 'b', type: 'synth' })).toBeNull();
    });
});
