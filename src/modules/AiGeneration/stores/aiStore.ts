import { createStore } from '#/infra/store/createStore';

export type AiTaskType = 'midi-generation' | 'stem-separation' | 'denoise';
export type AiTaskStatus = 'idle' | 'processing' | 'success' | 'error';

/**
 * Success payload of a `midi-generation` task. Generation auto-commits the clip
 * into the arrangement before marking the task successful, so `clipId`/`trackId`
 * carry the committed clip's identity for the result card to audition or
 * re-select. They are optional because earlier tasks recorded only counts and
 * their cards must not render actions they cannot honour. Built-in fallback
 * runs record the chosen pattern; model runs leave both fields unset.
 */
export type AiMidiGenerationTaskData = {
    noteCount: number;
    warning?: string;
    clipId?: string;
    trackId?: string;
    fallbackPatternId?: string;
    fallbackPatternName?: string;
};

export type AiTaskResult = {
    id: string;
    type: AiTaskType;
    status: AiTaskStatus;
    prompt?: string;
    timestamp: number;
    error?: string;
    data?: unknown;
    durationMs?: number;
};

export type AiState = {
    tasks: AiTaskResult[];
    isPanelOpen: boolean;
};

const initialState: AiState = {
    tasks: [],
    isPanelOpen: false,
};

export const aiStore = createStore<AiState>({ initialData: initialState });

export function getAiSnapshot() {
    return aiStore.value ?? initialState;
}
