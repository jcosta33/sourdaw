import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { addGlutenDevice, closeGlutenProject } from '../../../__tests__/glutenPanelProject';
import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { glutenStore } from '../../../stores/glutenStore';
import { bridgeDeps } from '../../../useCases/glutenParamBridge/helpers';
import { GlutenCurveColumn } from '../GlutenCurveColumn';

/** The id `addGlutenDevice` gives its Gluten. */
const DEVICE_ID = 'a';

/** A frame, after which a transient value has reached the engine. */
const FRAME_MS = 20;

function renderColumn() {
    const engine = vi.spyOn(bridgeDeps, 'updateDeviceParam').mockImplementation(() => {});
    const commit = vi.spyOn(bridgeDeps, 'executeUserAppAction');
    vi.spyOn(bridgeDeps, 'resolveEligibleDeviceWriteTarget').mockReturnValue({
        status: 'eligible',
        trackId: 'track',
        deviceId: DEVICE_ID,
    });
    const view = render(<GlutenCurveColumn deviceId={DEVICE_ID} patch={DEFAULT_PATCH} />);
    const curve = screen.getByRole('img', { name: 'Gluten compressor transfer curve' });
    curve.getBoundingClientRect = () => new DOMRect(0, 0, 362, 362);
    const engineThresholds = () => engine.mock.calls.map(([, , , value]) => value);

    return { ...view, curve, engineThresholds, commit };
}

describe('GlutenCurveColumn closed during a drag', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        glutenStore.set({});
        addGlutenDevice({});
        // jsdom gives SVG elements no pointer capture.
        SVGElement.prototype.setPointerCapture = () => {};
    });
    afterEach(() => {
        Reflect.deleteProperty(SVGElement.prototype, 'setPointerCapture');
        vi.restoreAllMocks();
        vi.useRealTimers();
        closeGlutenProject();
    });

    it('puts the engine and the session back to the threshold the song has', () => {
        const { curve, unmount, engineThresholds, commit } = renderColumn();

        // 181 of 362 units is -30 dB.
        fireEvent.pointerDown(curve, { clientX: 181, pointerId: 1 });
        vi.advanceTimersByTime(FRAME_MS);
        expect(engineThresholds()).toEqual([-30]);
        unmount();
        vi.advanceTimersByTime(FRAME_MS);

        expect(engineThresholds()).toEqual([-30, DEFAULT_PATCH.threshold]);
        expect(glutenStore.value?.[DEVICE_ID]?.patch.threshold).toBe(DEFAULT_PATCH.threshold);
        expect(commit).not.toHaveBeenCalled();
    });

    it('never gives the engine a preview it had not yet taken', () => {
        const { curve, unmount, engineThresholds } = renderColumn();

        fireEvent.pointerDown(curve, { clientX: 181, pointerId: 1 });
        unmount();
        vi.advanceTimersByTime(FRAME_MS);

        expect(engineThresholds()).toEqual([DEFAULT_PATCH.threshold]);
    });

    it('writes nothing when the drag had ended before closing', () => {
        const { curve, unmount, engineThresholds, commit } = renderColumn();
        commit.mockResolvedValue(undefined);

        fireEvent.pointerDown(curve, { clientX: 181, pointerId: 1 });
        vi.advanceTimersByTime(FRAME_MS);
        fireEvent.pointerUp(curve, { clientX: 181, pointerId: 1 });
        unmount();
        vi.advanceTimersByTime(FRAME_MS);

        expect(engineThresholds()).toEqual([-30]);
        expect(commit).toHaveBeenCalledTimes(1);
    });
});
