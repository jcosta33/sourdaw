import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { aiBackendPreferenceStore, machineMemoryStore } from '#/modules/AiRuntime/stores';
import { capabilityStore } from '#/modules/BrowserAi/stores';

import { pickedLocalModelStore } from '../../../stores/pickedLocalModelStore';
import { PromptBar } from '../PromptBar';

import type { PromptExecutionState } from '../../hooks/usePromptExecution';

const module_mocks = vi.hoisted(() => ({ use_prompt_execution: vi.fn() }));

vi.mock('../../hooks/usePromptExecution', () => ({
    usePromptExecution: module_mocks.use_prompt_execution,
}));

const inputRef: PromptExecutionState['inputRef'] = { current: null };
const formRef: PromptExecutionState['formRef'] = { current: null };

// The field is focused, so its window and the status badge in it are drawn.
const promptState = (llmStatus: PromptExecutionState['llmStatus']): PromptExecutionState => ({
    value: '',
    setValue: vi.fn(),
    isProcessing: false,
    approval: null,
    selectionTags: [],
    fuzzyResults: [],
    selectedIndex: -1,
    isFocused: true,
    setIsFocused: vi.fn(),
    willUseLlm: false,
    inputRef,
    formRef,
    llmStatus,
    handleKeyDown: vi.fn(),
    handleSubmit: vi.fn(),
    executePreset: vi.fn(),
    cancelProcessing: vi.fn(),
    handleLoadModel: vi.fn(),
    dismissTag: vi.fn(),
});

const LIGHT_MODEL_ID = 'Qwen3-1.7B-q4f16_1-MLC';

describe('PromptBar model pick', () => {
    beforeEach(() => {
        capabilityStore.set({
            phase: 'done',
            report: {
                capability: 'supported',
                webGpu: { status: 'supported' },
                webGpuTier: 'not-measured',
                crossOriginIsolated: true,
                workerAvailable: true,
                opfsAvailable: true,
                inference: { status: 'not-measured', reason: 'not-requested' },
                detectedAt: 0,
            },
        });
        aiBackendPreferenceStore.set('auto');
        machineMemoryStore.set({ state: 'unavailable' });
        pickedLocalModelStore.set({ modelId: null });
    });

    it('keeps the picked model through its load, so a storage refusal offers Retry on it', () => {
        module_mocks.use_prompt_execution.mockReturnValue(promptState({ state: 'idle' }));
        const { rerender } = render(<PromptBar onReviewRun={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: 'Load AI' }));
        fireEvent.click(screen.getByRole('button', { name: /^Light/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Download and load Light' }));

        // While the load runs the field shows the status beside its input, on a badge of its own.
        module_mocks.use_prompt_execution.mockReturnValue(
            promptState({ state: 'loading', progress: 0.4, text: 'Downloading' })
        );
        rerender(<PromptBar onReviewRun={vi.fn()} />);
        expect(screen.getByText('40%')).toBeInTheDocument();

        module_mocks.use_prompt_execution.mockReturnValue(
            promptState({
                state: 'error',
                message: 'The Light model needs more storage than this browser has left.',
                refusal: {
                    reason: 'insufficient-storage',
                    modelId: LIGHT_MODEL_ID,
                    requiredBytes: 990_000_000,
                    availableBytes: 500_000_000,
                },
            })
        );
        rerender(<PromptBar onReviewRun={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: 'Not enough storage' }));

        expect(screen.getByRole('button', { name: /^Light/ })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });
});
