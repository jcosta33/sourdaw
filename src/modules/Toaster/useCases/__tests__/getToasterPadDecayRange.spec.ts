import { describe, expect, it } from 'vitest';

import { createDefaultKit } from '../../models/ToasterKit';
import { getToasterPadDecayRange } from '../getToasterPadDecayRange';

describe('getToasterPadDecayRange', () => {
    it('maps known closed and open FM aliases and explicit overrides', () => {
        const kit = createDefaultKit();
        const pad = kit.pads[0];
        if (!pad) {
            throw new Error('Expected pad');
        }
        pad.engineType = 'hihat-fm-closed';
        expect(getToasterPadDecayRange(kit, pad)).toEqual({ min: 0, max: (0.06 - 0.01) / 0.79 });
        pad.engineType = 'hihat-fm-open';
        expect(getToasterPadDecayRange(kit, pad)).toEqual({ min: (0.25 - 0.01) / 0.79, max: 1 });
        pad.engineType = 'kick-808';
        pad.engineParams = { engine_type: 2, open: 0 };
        expect(getToasterPadDecayRange(kit, pad)).toEqual({ min: 0, max: (0.06 - 0.01) / 0.79 });
        pad.engineParams.open = 1;
        expect(getToasterPadDecayRange(kit, pad)).toEqual({ min: (0.25 - 0.01) / 0.79, max: 1 });
        // Engine reset preserves is_open even when its write follows the open parameter.
        pad.engineParams = { open: 1, engine_type: 2 };
        expect(getToasterPadDecayRange(kit, pad)).toEqual({ min: (0.25 - 0.01) / 0.79, max: 1 });
    });

    it('preserves the full range for non-FM and unknown articulation or voice', () => {
        const kit = createDefaultKit();
        const pad = kit.pads[0];
        if (!pad) {
            throw new Error('Expected pad');
        }
        expect(getToasterPadDecayRange(kit, pad)).toEqual({ min: 0, max: 1 });
        pad.engineParams = { engine_type: 2 };
        expect(getToasterPadDecayRange(kit, pad)).toEqual({ min: 0, max: 1 });
        pad.engineParams = {};
        Object.assign(pad, { engineType: 'unknown-voice' });
        expect(getToasterPadDecayRange(kit, pad)).toEqual({ min: 0, max: 1 });
    });
});
