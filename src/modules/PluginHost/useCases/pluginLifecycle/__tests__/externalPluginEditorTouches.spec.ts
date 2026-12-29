import { beforeEach, describe, expect, it, vi } from 'vitest';

import { externalPluginEditorTouchState } from '../externalPluginEditorTouchState';
import { isExternalPluginEditorActivationCurrent } from '../isExternalPluginEditorActivationCurrent';
import { observeExternalPluginEditorTouches } from '../observeExternalPluginEditorTouches';
import { publishExternalPluginEditorTouches } from '../publishExternalPluginEditorTouches';
import { setExternalPluginEditorTouchActivation } from '../setExternalPluginEditorTouchActivation';

vi.mock('../watchExternalPluginParameterEvents', () => ({ watchExternalPluginParameterEvents: vi.fn() }));

describe('activation-bound native editor Touch producer', () => {
    beforeEach(() => {
        externalPluginEditorTouchState.activations.clear();
        externalPluginEditorTouchState.observers.clear();
        externalPluginEditorTouchState.nextGesture = 1;
    });

    it('admits only bracketed editor samples from the current activation', () => {
        const observed = vi.fn();
        const stop = observeExternalPluginEditorTouches(observed);
        setExternalPluginEditorTouchActivation('instance', 55);
        publishExternalPluginEditorTouches({
            instance_id: 'instance',
            generation: 54,
            events: [
                { param_id: 4, kind: 'gesture_begin', editor: true },
                { param_id: 4, kind: 'value', editor: true, value: 0.1 },
            ],
        });
        publishExternalPluginEditorTouches({
            instance_id: 'instance',
            generation: 55,
            events: [
                { param_id: 4, kind: 'value', editor: true, value: 0.2 },
                { param_id: 4, kind: 'gesture_begin', editor: true },
                { param_id: 4, kind: 'value', value: 0.3 },
                { param_id: 4, kind: 'value', editor: true, value: 0.7 },
                { param_id: 4, kind: 'gesture_end', editor: true },
                { param_id: 4, kind: 'value', editor: true, value: 0.9 },
            ],
        });
        expect(observed.mock.calls.map(([event]) => event)).toEqual([
            { instanceId: 'instance', parameterId: 4, generation: 55, gesture: 1, kind: 'value', value: 0.7 },
            { instanceId: 'instance', parameterId: 4, generation: 55, gesture: 1, kind: 'release' },
        ]);
        expect(isExternalPluginEditorActivationCurrent('instance', 55)).toBe(true);
        stop();
    });

    it('distinguishes loss from deliberate finish and retires replaced activations', () => {
        const observed = vi.fn();
        observeExternalPluginEditorTouches(observed);
        setExternalPluginEditorTouchActivation('instance', 55);
        publishExternalPluginEditorTouches({
            instance_id: 'instance',
            generation: 55,
            events: [
                { param_id: 4, kind: 'gesture_begin', editor: true },
                { param_id: 4, kind: 'gesture_end', cancelled: true },
                { param_id: 8, kind: 'gesture_begin', editor: true },
                { param_id: 8, kind: 'value', editor: true, value: 0.8 },
            ],
        });
        setExternalPluginEditorTouchActivation('instance', 56);
        publishExternalPluginEditorTouches({
            instance_id: 'instance',
            generation: 55,
            events: [
                { param_id: 8, kind: 'gesture_end', editor: true },
            ],
        });
        expect(observed.mock.calls.map(([event]) => event.kind)).toEqual(['cancel', 'value', 'cancel']);
        expect(observed.mock.calls.at(-1)?.[0]).toMatchObject({ generation: 55, gesture: 2, parameterId: 8 });
        expect(isExternalPluginEditorActivationCurrent('instance', 55)).toBe(false);
    });
});
