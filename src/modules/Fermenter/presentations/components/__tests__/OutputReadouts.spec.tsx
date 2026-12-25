import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireFermenterTelemetry, resetFermenterTelemetry } from '../../../stores/fermenterTelemetryStore';
import { OutputReadouts } from '../OutputReadouts';

const DEVICE = 'fermenter-readouts';

describe('OutputReadouts voice count', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    });

    afterEach(() => {
        cleanup();
        vi.runOnlyPendingTimers();
        resetFermenterTelemetry();
        vi.useRealTimers();
    });

    it('shows the measured count and returns to unavailable when the device is removed', () => {
        const owner = acquireFermenterTelemetry(DEVICE);
        function publish(activeVoices: number): void {
            act(() => {
                owner.publish({ peakL: 0, peakR: 0, scopeBuffer: new Float32Array(), activeVoices });
                vi.advanceTimersByTime(16);
            });
        }
        render(<OutputReadouts deviceId={DEVICE} />);
        expect(screen.getByText('Voices unavailable')).toBeInTheDocument();

        publish(0);
        expect(screen.getByText('0 voices')).toBeInTheDocument();
        publish(1);
        expect(screen.getByText('1 voice')).toBeInTheDocument();
        act(() => owner.release());

        expect(screen.getByText('Voices unavailable')).toBeInTheDocument();
    });
});
