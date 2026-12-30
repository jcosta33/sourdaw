import { type CSSProperties, type ReactElement, type ReactNode } from 'react';

import { DawPanelSurface } from '#/components/daw/DawPanelSurface';

import { AGENT_EXECUTION_MODES } from '../../../models/AgentExecutionMode';
import { type ChatState } from '../../../models/Chat';
import { stopGenerating, toggleReasoning } from '../../../stores/chatStore';
import { type AgentRunPendingEffectRecoveryProjection } from '../../../stores/selectAgentRunPendingEffectRecoveries';
import { type PreparedStemImportManualRepairProjection } from '../../../stores/selectPreparedStemImportManualRepairs';
import { type agentRunControls } from '../../../useCases/getAgentRunControlProjection';
import { type selectRetainedSectionRenderManualReviews } from '../../../useCases/selectRetainedSectionRenderManualReviews';
import { AgentRunDecisionControls } from '../../components/AgentRunDecisionControls';
import { ChatComposer } from '../../components/ChatComposer';

import { ChatPanelHeader } from './ChatPanelHeader';
import { ChatPanelRetainedStatus } from './ChatPanelRetainedStatus';
import { ChatThread } from './ChatThread';
import { type ChatPanelController } from './useChatPanelController';

type DecisionRun = ReturnType<typeof agentRunControls.listDecisions>[number];
type RetainedReview = ReturnType<typeof selectRetainedSectionRenderManualReviews>[number];

export type ChatPanelViewProps = {
    style?: CSSProperties;
    routeBadge?: ReactNode;
    chatState: ChatState;
    controller: ChatPanelController;
    decisionRuns: DecisionRun[];
    pendingEffectContinuations: AgentRunPendingEffectRecoveryProjection[];
    preparedStemManualRepairs: PreparedStemImportManualRepairProjection[];
    retainedSectionRenderManualReviews: RetainedReview[];
    llmAvailable: boolean;
    isCheckingLlmAvailability: boolean;
};

export function ChatPanelView({
    style,
    routeBadge,
    chatState,
    controller,
    decisionRuns,
    pendingEffectContinuations,
    preparedStemManualRepairs,
    retainedSectionRenderManualReviews,
    llmAvailable,
    isCheckingLlmAvailability,
}: ChatPanelViewProps): ReactElement {
    return (
        <DawPanelSurface
            as="aside"
            tone="dock"
            aria-label="Agent"
            className="contain-strict overflow-hidden relative select-none"
            style={style}
        >
            <ChatPanelHeader isGenerating={chatState.isGenerating} />
            <AgentRunDecisionControls
                decisions={decisionRuns}
                statusMessage={controller.decisionStatusMessage}
                onResumeDecision={controller.handleResumeDecision}
            />
            <ChatPanelRetainedStatus message={controller.retainedReviewStatusMessage} />
            {/* Scrollable message list. aria-live announces streamed assistant
                output for screen-reader users during the long (30–90s) planning
                pass; aria-busy signals that generation is in progress. */}
            <div
                className="flex-1 overflow-y-auto overflow-x-hidden px-3 pt-3 select-text"
                role="log"
                aria-live="polite"
                aria-relevant="additions text"
                aria-busy={chatState.isGenerating}
                aria-label="Chat conversation"
            >
                <ChatThread
                    chatState={chatState}
                    pendingEffectContinuations={pendingEffectContinuations}
                    preparedStemManualRepairs={preparedStemManualRepairs}
                    retainedSectionRenderManualReviews={retainedSectionRenderManualReviews}
                    handleConfirmPendingActions={controller.handleConfirmPendingActions}
                    handleCancelPendingActions={controller.handleCancelPendingActions}
                    handleProposeSuggestion={controller.handleProposeSuggestion}
                    handleStopRun={controller.handleStopRun}
                    handleRecoverPendingEffects={controller.handleRecoverPendingEffects}
                    setRetainedReviewStatusMessage={controller.setRetainedReviewStatusMessage}
                    retainedPreviewCoordinator={controller.retainedPreviewCoordinator}
                    messagesEndRef={controller.messagesEndRef}
                />
            </div>
            <ChatComposer
                executionMode={controller.executionMode}
                executionModes={AGENT_EXECUTION_MODES}
                enableReasoning={chatState.enableReasoning}
                isGenerating={chatState.isGenerating}
                inputValue={controller.inputValue}
                textareaRef={controller.textareaRef}
                onChange={controller.setInputValue}
                onKeyDown={controller.handleKeyDown}
                onExecutionModeChange={controller.handleExecutionModeChange}
                onToggleReasoning={toggleReasoning}
                onSend={controller.handleSend}
                onStop={stopGenerating}
                llmAvailable={llmAvailable}
                isCheckingLlmAvailability={isCheckingLlmAvailability}
                routeBadge={routeBadge}
            />
        </DawPanelSurface>
    );
}
