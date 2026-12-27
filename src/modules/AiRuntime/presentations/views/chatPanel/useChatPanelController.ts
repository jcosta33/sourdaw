import { type Dispatch, type SetStateAction, useEffect, useRef, useState, type KeyboardEvent } from 'react';

import { type AgentExecutionMode } from '../../../models/AgentExecutionMode';
import { type ChatState } from '../../../models/Chat';
import { appendChatMessage, setChatMode } from '../../../stores/chatStore';
import { proposeAnswerSuggestion } from '../../../useCases/aiPanelActions/proposeAnswerSuggestion';
import { agentRunCancellation } from '../../../useCases/cancelAgentRun';
import { cancelPendingChatActions } from '../../../useCases/cancelPendingChatActions';
import { confirmPendingChatActions } from '../../../useCases/confirmPendingChatActions';
import { agentRunControls } from '../../../useCases/getAgentRunControlProjection';
import { recoverAgentRunPendingEffects } from '../../../useCases/recoverAgentRunPendingEffects';
import { sendChatMessage } from '../../../useCases/sendChatMessage';
import { type RetainedSectionRenderPreviewCoordinator } from '../RetainedSectionRenderManualReview';

type DecisionRun = ReturnType<typeof agentRunControls.listDecisions>[number];

function useChatPanelLocalState(chatState: ChatState | null | undefined) {
    const [inputValue, setInputValue] = useState('');
    const [decisionStatusMessage, setDecisionStatusMessage] = useState<string | null>(null);
    const [retainedReviewStatusMessage, setRetainedReviewStatusMessage] = useState<string | null>(null);
    const activeRetainedPreviewRef = useRef<{ ownerId: string; stop: () => void } | null>(null);
    const [retainedPreviewCoordinator] = useState<RetainedSectionRenderPreviewCoordinator>(() => ({
        stopOther: (ownerId) => {
            const active = activeRetainedPreviewRef.current;
            if (active === null || active.ownerId === ownerId) {
                return;
            }
            activeRetainedPreviewRef.current = null;
            active.stop();
        },
        register: (ownerId, stop) => {
            activeRetainedPreviewRef.current = { ownerId, stop };
        },
        release: (ownerId) => {
            if (activeRetainedPreviewRef.current?.ownerId === ownerId) {
                activeRetainedPreviewRef.current = null;
            }
        },
    }));
    const messagesEndRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const [executionMode, setExecutionMode] = useState<AgentExecutionMode>(
        chatState?.chatMode === 'prompt' ? 'apply' : 'explain'
    );

    // Auto scroll bottom when new message streams
    useEffect(() => {
        if (messagesEndRef.current) {
            messagesEndRef.current.scrollIntoView({ behavior: 'smooth' });
        }
    }, [chatState?.messages]);

    return {
        inputValue,
        setInputValue,
        decisionStatusMessage,
        setDecisionStatusMessage,
        retainedReviewStatusMessage,
        setRetainedReviewStatusMessage,
        retainedPreviewCoordinator,
        messagesEndRef,
        textareaRef,
        executionMode,
        setExecutionMode,
    };
}

type ChatPanelLocalState = ReturnType<typeof useChatPanelLocalState>;

function sendChatPanelRequest(input: {
    inputValue: string;
    setInputValue: Dispatch<SetStateAction<string>>;
    isGenerating: boolean | undefined;
    executionMode: AgentExecutionMode;
    textareaRef: { current: HTMLTextAreaElement | null };
}): void {
    const request = input.inputValue.trim();
    if (!request || input.isGenerating) {
        return;
    }
    input.setInputValue('');
    void sendChatMessage(request, { mode: input.executionMode }).then(
        () => {
            // Admission accepted: keep the composer clear unless newer text already replaced it.
            input.setInputValue((current) => (current === request ? '' : current));
            return undefined;
        },
        (error: unknown) => {
            // Rejected before admission, so no conversation message was appended: restore the
            // request for retry and announce the failure in the conversation.
            const reason = error instanceof Error ? error.message : 'The message could not be sent.';
            input.setInputValue((current) => (current.length === 0 ? request : current));
            appendChatMessage({
                id: `msg-${crypto.randomUUID()}`,
                role: 'assistant',
                content: reason,
                timestamp: Date.now(),
                error: reason,
            });
            return undefined;
        }
    );

    // Return focus to input area after sending
    setTimeout(() => {
        input.textareaRef.current?.focus();
    }, 10);
}

function proposeChatAnswerSuggestion(messageId: string): void {
    void proposeAnswerSuggestion(messageId).catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : 'The suggestion could not be proposed.';
        appendChatMessage({
            id: `msg-${crypto.randomUUID()}`,
            role: 'assistant',
            content: reason,
            timestamp: Date.now(),
            error: reason,
        });
    });
}

async function resumeChatDecision(input: {
    runId: string;
    alternativeId: string;
    decisionRuns: readonly DecisionRun[];
    setDecisionStatusMessage: Dispatch<SetStateAction<string | null>>;
}): Promise<void> {
    const decisionRun = input.decisionRuns.find((run) => run.runId === input.runId);
    if (decisionRun === undefined || !decisionRun.allowedActions.resume) {
        input.setDecisionStatusMessage(
            decisionRun?.resumeRejectionReason ?? 'The pending decision is unavailable or already consumed.'
        );
        return;
    }
    const alternative = decisionRun.decision.alternatives.find((candidate) => candidate.id === input.alternativeId);
    if (alternative === undefined) {
        input.setDecisionStatusMessage('The selected decision alternative is unavailable.');
        return;
    }

    input.setDecisionStatusMessage(`Resuming with ${alternative.label}.`);
    const result = await agentRunControls.resumeDecision({
        runId: input.runId,
        alternativeId: input.alternativeId,
    });
    if (result.status === 'resumed') {
        input.setDecisionStatusMessage(`Started replacement agent run ${result.runId}.`);
    } else {
        input.setDecisionStatusMessage(result.reason);
    }
}

function createChatPanelHandlers(
    local: ChatPanelLocalState,
    chatState: ChatState | null | undefined,
    decisionRuns: readonly DecisionRun[]
) {
    const handleSend = (): void => {
        sendChatPanelRequest({
            inputValue: local.inputValue,
            setInputValue: local.setInputValue,
            isGenerating: chatState?.isGenerating,
            executionMode: local.executionMode,
            textareaRef: local.textareaRef,
        });
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
        if (event.nativeEvent.isComposing) {
            return;
        }
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            handleSend();
        }
    };

    const handleResumeDecision = (runId: string, alternativeId: string): void => {
        void resumeChatDecision({
            runId,
            alternativeId,
            decisionRuns,
            setDecisionStatusMessage: local.setDecisionStatusMessage,
        });
    };

    return {
        handleSend,
        handleProposeSuggestion: proposeChatAnswerSuggestion,
        handleKeyDown,
        handleConfirmPendingActions: (confirmationId: string): void => {
            void confirmPendingChatActions({ confirmationId });
        },
        handleCancelPendingActions: (confirmationId: string): void => {
            void cancelPendingChatActions({ confirmationId });
        },
        handleStopRun: (runId: string): void => {
            void agentRunCancellation.cancel({ runId, reason: 'Cancelled by user' });
        },
        handleResumeDecision,
        handleRecoverPendingEffects: (runId: string, batchId: string): void => {
            void recoverAgentRunPendingEffects({ runId, batchId });
        },
        handleExecutionModeChange: (mode: AgentExecutionMode): void => {
            local.setExecutionMode(mode);
            setChatMode(mode === 'explain' ? 'chat' : 'prompt');
        },
    };
}

export function useChatPanelController(input: {
    chatState: ChatState | null | undefined;
    decisionRuns: readonly DecisionRun[];
}) {
    const local = useChatPanelLocalState(input.chatState);
    const handlers = createChatPanelHandlers(local, input.chatState, input.decisionRuns);
    return { ...local, ...handlers };
}

export type ChatPanelController = ReturnType<typeof useChatPanelController>;
