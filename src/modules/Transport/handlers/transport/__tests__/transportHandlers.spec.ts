import { describe, it, expect, vi, beforeEach } from 'vitest';

import { defaultTransportState } from '../../../models/TransportState';
import { transportStore } from '../../../stores/transportStore';
import { handleAddTimeSignatureChange } from '../handleAddTimeSignatureChange';
import { handleRemoveTimeSignatureChange } from '../handleRemoveTimeSignatureChange';
import { handleRestorePunchRegion } from '../handleRestorePunchRegion';
import { handleSeekPlayhead } from '../handleSeekPlayhead';
import { handleSetCountInBars } from '../handleSetCountInBars';
import { handleSetLoopRegion } from '../handleSetLoopRegion';
import { handleSetMetronomeVolume } from '../handleSetMetronomeVolume';
import { handleSetPreRollBars } from '../handleSetPreRollBars';
import { handleSetPunchIn } from '../handleSetPunchIn';
import { handleSetPunchOut } from '../handleSetPunchOut';
import { handleStopPlayback } from '../handleStopPlayback';
import { handleToggleCountIn } from '../handleToggleCountIn';
import { handleToggleLoop } from '../handleToggleLoop';
import { handleToggleMetronome } from '../handleToggleMetronome';
import { handleTogglePlayback } from '../handleTogglePlayback';
import { handleTogglePreRoll } from '../handleTogglePreRoll';
import { handleTogglePunch } from '../handleTogglePunch';
import { handleToggleRecording } from '../handleToggleRecording';

const mocks = vi.hoisted(() => ({
    togglePlayback: vi.fn(),
    stopPlayback: vi.fn(),
    executePlayheadSeek: vi.fn<() => Promise<boolean>>(),
    toggleLoop: vi.fn(),
    setLoopRegion: vi.fn(),
    addTimeSignatureChange: vi.fn(),
    removeTimeSignatureChange: vi.fn(),
    restorePunchRegion: vi.fn(),
    setCountInBars: vi.fn(() => ({ status: 'written' as const })),
    setMetronomeVolume: vi.fn(),
    setPreRollBars: vi.fn(() => ({ status: 'written' as const })),
    setPunchIn: vi.fn(),
    setPunchOut: vi.fn(),
    setCountInEnabled: vi.fn(),
    setPreRollEnabled: vi.fn(),
    toggleMetronome: vi.fn(),
    togglePunchEnabled: vi.fn(),
    toggleRecording: vi.fn(),
}));

vi.mock('../../../useCases/transportControls/togglePlayback', () => ({ togglePlayback: mocks.togglePlayback }));
vi.mock('../../../useCases/transportControls/stopPlayback', () => ({ stopPlayback: mocks.stopPlayback }));
vi.mock('../../../useCases/transportControls/executePlayheadSeek', () => ({
    executePlayheadSeek: mocks.executePlayheadSeek,
}));
vi.mock('../../../useCases/transportControls/toggleLoop', () => ({ toggleLoop: mocks.toggleLoop }));
vi.mock('../../../useCases/transportControls/setLoopRegion', () => ({ setLoopRegion: mocks.setLoopRegion }));
vi.mock('../../../useCases/timeSignatureChanges/addTimeSignatureChange', () => ({
    addTimeSignatureChange: mocks.addTimeSignatureChange,
}));
vi.mock('../../../useCases/timeSignatureChanges/removeTimeSignatureChange', () => ({
    removeTimeSignatureChange: mocks.removeTimeSignatureChange,
}));
vi.mock('../../../useCases/transportControls/restorePunchRegion', () => ({
    restorePunchRegion: mocks.restorePunchRegion,
}));
vi.mock('../../../useCases/transportControls/setCountInBars', () => ({ setCountInBars: mocks.setCountInBars }));
vi.mock('../../../useCases/transportControls/setMetronomeVolume', () => ({
    setMetronomeVolume: mocks.setMetronomeVolume,
}));
vi.mock('../../../useCases/transportControls/setPreRollBars', () => ({ setPreRollBars: mocks.setPreRollBars }));
vi.mock('../../../useCases/transportControls/setPunchIn', () => ({ setPunchIn: mocks.setPunchIn }));
vi.mock('../../../useCases/transportControls/setPunchOut', () => ({ setPunchOut: mocks.setPunchOut }));
vi.mock('../../../useCases/transportControls/setCountInEnabled', () => ({
    setCountInEnabled: mocks.setCountInEnabled,
}));
vi.mock('../../../useCases/transportControls/setPreRollEnabled', () => ({
    setPreRollEnabled: mocks.setPreRollEnabled,
}));
vi.mock('../../../useCases/transportControls/toggleMetronome', () => ({ toggleMetronome: mocks.toggleMetronome }));
vi.mock('../../../useCases/transportControls/togglePunchEnabled', () => ({
    togglePunchEnabled: mocks.togglePunchEnabled,
}));
vi.mock('../../../useCases/transportControls/toggleRecording', () => ({ toggleRecording: mocks.toggleRecording }));

describe('Transport Handlers', () => {
    beforeEach(() => vi.clearAllMocks());

    it('handleTogglePlayback delegates to use case', () => {
        void handleTogglePlayback.execute({ type: 'togglePlayback', payload: undefined });
        expect(mocks.togglePlayback).toHaveBeenCalled();
    });

    it('handleStopPlayback delegates to the use case and exposes its runtime completion', async () => {
        const completion = Promise.resolve();
        mocks.stopPlayback.mockReturnValueOnce(completion);

        const execution = handleStopPlayback.execute({ type: 'stopPlayback', payload: undefined });

        if (!execution || execution instanceof Promise || !execution.afterRuntimeExecution) {
            throw new Error('Expected a written Stop result with runtime completion');
        }
        expect(execution.status).toBe('written');
        await execution.afterRuntimeExecution();
        expect(mocks.stopPlayback).toHaveBeenCalledOnce();
    });

    it('handleSeekPlayhead delegates to the use case and exposes its runtime completion', async () => {
        mocks.executePlayheadSeek.mockResolvedValueOnce(true);

        const execution = handleSeekPlayhead.execute({ type: 'seekPlayhead', payload: { beat: 16 } });

        expect(mocks.executePlayheadSeek).toHaveBeenCalledWith(16);
        if (!execution || execution instanceof Promise || !execution.afterRuntimeExecution) {
            throw new Error('Expected a written seek result with runtime completion');
        }
        expect(execution.status).toBe('written');
        await execution.afterRuntimeExecution();
    });

    it('handleToggleLoop delegates to use case', () => {
        void handleToggleLoop.execute({ type: 'toggleLoop', payload: undefined });
        expect(mocks.toggleLoop).toHaveBeenCalled();
    });

    it('handleSetLoopRegion delegates to use case', () => {
        void handleSetLoopRegion.execute({ type: 'setLoopRegion', payload: { startBeat: 0, endBeat: 4 } });
        expect(mocks.setLoopRegion).toHaveBeenCalledWith(0, 4, false);
    });

    it('handleAddTimeSignatureChange delegates to use case', () => {
        void handleAddTimeSignatureChange.execute({
            type: 'addTimeSignatureChange',
            payload: { beat: 0, numerator: 3, denominator: 4 },
        });
        expect(mocks.addTimeSignatureChange).toHaveBeenCalledWith(0, 3, 4);
    });

    it('handleRemoveTimeSignatureChange delegates to use case', () => {
        void handleRemoveTimeSignatureChange.execute({ type: 'removeTimeSignatureChange', payload: { beat: 4 } });
        expect(mocks.removeTimeSignatureChange).toHaveBeenCalledWith(4);
    });

    it('handleSetCountInBars delegates to use case', () => {
        void handleSetCountInBars.execute({ type: 'setCountInBars', payload: { bars: 2 } });
        expect(mocks.setCountInBars).toHaveBeenCalledWith(2, undefined);
    });

    it('handleSetMetronomeVolume delegates to use case', () => {
        void handleSetMetronomeVolume.execute({ type: 'setMetronomeVolume', payload: { volume: 0.5 } });
        expect(mocks.setMetronomeVolume).toHaveBeenCalledWith(0.5);
    });

    it('handleSetPreRollBars delegates to use case', () => {
        void handleSetPreRollBars.execute({ type: 'setPreRollBars', payload: { bars: 1 } });
        expect(mocks.setPreRollBars).toHaveBeenCalledWith(1, undefined);
    });

    it('handleSetPunchIn delegates to use case and reports a written outcome', () => {
        mocks.setPunchIn.mockReturnValueOnce(true);

        const result = handleSetPunchIn.execute({ type: 'setPunchIn', payload: { beat: 8 } });

        expect(mocks.setPunchIn).toHaveBeenCalledWith(8);
        expect(result).toEqual({ status: 'written' });
    });

    it('handleSetPunchOut delegates to use case and reports a written outcome', () => {
        mocks.setPunchOut.mockReturnValueOnce(true);

        const result = handleSetPunchOut.execute({ type: 'setPunchOut', payload: { beat: 16 } });

        expect(mocks.setPunchOut).toHaveBeenCalledWith(16);
        expect(result).toEqual({ status: 'written' });
    });

    it('reports no-write when either punch setter declines the write', () => {
        mocks.setPunchIn.mockReturnValueOnce(false);
        mocks.setPunchOut.mockReturnValueOnce(false);

        expect(handleSetPunchIn.execute({ type: 'setPunchIn', payload: { beat: 8 } })).toEqual({
            status: 'no-write',
        });
        expect(handleSetPunchOut.execute({ type: 'setPunchOut', payload: { beat: 16 } })).toEqual({
            status: 'no-write',
        });
    });

    it('handleRestorePunchRegion delegates the complete pair to the atomic use case', () => {
        const payload = {
            expected: { punchInBeat: 20, punchOutBeat: 21 },
            replacement: { punchInBeat: 4, punchOutBeat: 12 },
        };

        void handleRestorePunchRegion.execute({ type: 'restorePunchRegion', payload });

        expect(mocks.restorePunchRegion).toHaveBeenCalledWith(payload);
    });

    it('handleRestorePunchRegion validates against projected punch state and already-achieved replacement', () => {
        transportStore.set({ ...defaultTransportState, punchInBeat: 4, punchOutBeat: 12 });
        const restore = {
            type: 'restorePunchRegion' as const,
            payload: {
                expected: { punchInBeat: 6, punchOutBeat: 12 },
                replacement: { punchInBeat: 4, punchOutBeat: 12 },
            },
        };

        expect(handleRestorePunchRegion.canReportConflict).toBe(true);
        expect(handleRestorePunchRegion.canReapplyAfterDivergence?.(restore)).toBe(true);
        expect(handleRestorePunchRegion.batchRestriction).not.toBe('missing-validation');
        // Already at replacement (no-write) is admitted.
        expect(handleRestorePunchRegion.validate?.(restore, { actions: [restore], actionIndex: 0 })).toBe(true);
        // Preceding setPunchIn(6) reaches expected and is admitted.
        const withPrefix = [{ type: 'setPunchIn' as const, payload: { beat: 6 } }, restore];
        expect(handleRestorePunchRegion.validate?.(restore, { actions: withPrefix, actionIndex: 1 })).toBe(true);
        // Diverged live region refuses.
        transportStore.set({ ...defaultTransportState, punchInBeat: 2, punchOutBeat: 10 });
        expect(handleRestorePunchRegion.validate?.(restore, { actions: [restore], actionIndex: 0 })).toBe(false);
        // Invalid region refuses.
        const invalid = {
            type: 'restorePunchRegion' as const,
            payload: {
                expected: { punchInBeat: 12, punchOutBeat: 4 },
                replacement: { punchInBeat: 4, punchOutBeat: 12 },
            },
        };
        expect(handleRestorePunchRegion.validate?.(invalid, { actions: [invalid], actionIndex: 0 })).toBe(false);
    });

    it('handleToggleCountIn delegates to use case', () => {
        transportStore.set({ ...defaultTransportState, countInEnabled: false });

        void handleToggleCountIn.execute({ type: 'toggleCountIn', payload: { enabled: true } });
        void handleToggleCountIn.execute({ type: 'toggleCountIn', payload: { enabled: false, expectedEnabled: true } });

        expect(mocks.setCountInEnabled).toHaveBeenNthCalledWith(1, { enabled: true, expectedEnabled: undefined });
        expect(mocks.setCountInEnabled).toHaveBeenNthCalledWith(2, { enabled: false, expectedEnabled: true });
    });

    it('handleToggleMetronome delegates to use case and describes guarded setMetronomeEnabled inverse and redo', () => {
        transportStore.set({ ...defaultTransportState, metronomeEnabled: false });

        expect(handleToggleMetronome.execute({ type: 'toggleMetronome', payload: undefined })).toEqual({
            status: 'written',
        });
        expect(mocks.toggleMetronome).toHaveBeenCalled();
        expect(handleToggleMetronome.describe({ type: 'toggleMetronome', payload: undefined })).toEqual({
            label: 'Enable metronome',
            inverseAction: { type: 'setMetronomeEnabled', payload: { enabled: false, expectedEnabled: true } },
            redoAction: { type: 'setMetronomeEnabled', payload: { enabled: true, expectedEnabled: false } },
        });
        expect(handleToggleMetronome.canReportConflict).not.toBe(true);
    });

    it('handleTogglePreRoll delegates to use case', () => {
        transportStore.set({ ...defaultTransportState, preRollEnabled: true });

        void handleTogglePreRoll.execute({ type: 'togglePreRoll', payload: { enabled: false } });
        void handleTogglePreRoll.execute({ type: 'togglePreRoll', payload: { enabled: true, expectedEnabled: false } });

        expect(mocks.setPreRollEnabled).toHaveBeenNthCalledWith(1, { enabled: false, expectedEnabled: undefined });
        expect(mocks.setPreRollEnabled).toHaveBeenNthCalledWith(2, { enabled: true, expectedEnabled: false });
    });

    it('handleTogglePunch delegates to use case', () => {
        void handleTogglePunch.execute({ type: 'togglePunch', payload: undefined });
        expect(mocks.togglePunchEnabled).toHaveBeenCalled();
    });

    it('handleToggleRecording delegates to use case', () => {
        void handleToggleRecording.execute({ type: 'toggleRecording', payload: undefined });
        expect(mocks.toggleRecording).toHaveBeenCalled();
    });
});
