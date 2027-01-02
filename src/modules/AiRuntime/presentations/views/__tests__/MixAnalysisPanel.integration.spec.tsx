import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getAnalysisHandlers, setMixAnalysisDisplayLifecycle } from '#/modules/AudioAnalysis/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { MixAnalysisPanel } from '../MixAnalysisPanel';

const mocks = vi.hoisted(() => ({
    get_last_clip_end_beat: vi.fn<() => number>(),
    render_agent_measurement_scope: vi.fn(),
    fail_lifecycle: vi.fn<(input: { token: number }) => void>(),
    toggle_panel: vi.fn<() => void>(),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: () => ({ result: null, isAnalyzing: false, panelOpen: true }),
}));

vi.mock('#/modules/AiRuntime/stores/mixAnalysisStore', () => ({
    mixAnalysisStore: { name: 'mixAnalysisStore' },
    toggleMixAnalysisPanel: mocks.toggle_panel,
}));

vi.mock('#/modules/Arrangement/useCases', async (import_original) => ({
    ...(await import_original<typeof import('#/modules/Arrangement/useCases')>()),
    getLastClipEndBeat: mocks.get_last_clip_end_beat,
}));

vi.mock('#/modules/AudioRendering/useCases', async (import_original) => ({
    ...(await import_original<typeof import('#/modules/AudioRendering/useCases')>()),
    renderAgentMeasurementScope: mocks.render_agent_measurement_scope,
}));

describe('MixAnalysisPanel action dispatch integration', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        clearHandlerRegistry();
        registerHandlerMap(getAnalysisHandlers());
        mocks.fail_lifecycle.mockClear();
        mocks.get_last_clip_end_beat.mockReset();
        mocks.get_last_clip_end_beat.mockReturnValue(16);
        mocks.render_agent_measurement_scope.mockReset();
        setMixAnalysisDisplayLifecycle({
            begin: () => 17,
            complete: () => undefined,
            fail: mocks.fail_lifecycle,
        });
    });

    afterEach(() => {
        clearHandlerRegistry();
        setMixAnalysisDisplayLifecycle({
            begin: () => null,
            complete: () => undefined,
            fail: () => undefined,
        });
    });

    it('should surface a real analyzeMix handler rejection after lifecycle cleanup', async () => {
        const failure = new Error('offline measurement unavailable');
        mocks.render_agent_measurement_scope.mockRejectedValue(failure);
        render(<MixAnalysisPanel />);

        fireEvent.click(screen.getByLabelText('Refresh mix analysis'));

        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(failure.message));
        expect(mocks.fail_lifecycle).toHaveBeenCalledWith({ token: 17 });
    });

    it('stops real registered mix analysis before rendering when command cancellation is already signalled', async () => {
        const controller = new AbortController();
        const cancellation = new Error('mix analysis cancelled');
        controller.abort(cancellation);

        await expect(executeUserAppAction({ type: 'analyzeMix' }, { signal: controller.signal })).rejects.toBe(
            cancellation
        );

        expect(mocks.fail_lifecycle).toHaveBeenCalledExactlyOnceWith({ token: 17 });
        expect(mocks.render_agent_measurement_scope).not.toHaveBeenCalled();
    });
});
