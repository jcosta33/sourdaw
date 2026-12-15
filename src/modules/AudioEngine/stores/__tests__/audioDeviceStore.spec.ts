import { describe, expect, it } from 'vitest';

import { audioDeviceStore } from '../audioDeviceStore';

describe('audioDeviceStore', () => {
    it('starts with no selected input or output', () => {
        expect(audioDeviceStore.value).toEqual({ selectedOutputId: null, selectedInputId: null });
    });
});
