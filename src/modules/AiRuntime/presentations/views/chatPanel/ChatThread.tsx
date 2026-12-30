import { Fragment, type ReactElement } from 'react';

import { RotateCw } from 'lucide-react';

import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { type ChatState } from '../../../models/Chat';
import { type AgentRunPendingEffectRecoveryProjection } from '../../../stores/selectAgentRunPendingEffectRecoveries';
import { type PreparedStemImportManualRepairProjection } from '../../../stores/selectPreparedStemImportManualRepairs';
import { type selectRetainedSectionRenderManualReviews } from '../../../useCases/selectRetainedSectionRenderManualReviews';
import { RetainedSectionRenderManualReview } from '../RetainedSectionRenderManualReview';

import { ChatMessageItem } from './ChatMessageItem';
import { useChatChangeLines } from './useChatChangeLines';
import { type ChatPanelController } from './useChatPanelController';

type RetainedReview = ReturnType<typeof selectRetainedSectionRenderManualReviews>[number];

export type ChatThreadProps = Pick<
    ChatPanelController,
    | 'handleConfirmPendingActions'
    | 'handleCancelPendingActions'
    | 'handleProposeSuggestion'
    | 'handleStopRun'
    | 'handleRecoverPendingEffects'
    | 'setRetainedReviewStatusMessage'
    | 'retainedPreviewCoordinator'
    | 'messagesEndRef'
> & {
    chatState: ChatState;
    pendingEffectContinuations: AgentRunPendingEffectRecoveryProjection[];
    preparedStemManualRepairs: PreparedStemImportManualRepairProjection[];
    retainedSectionRenderManualReviews: RetainedReview[];
};

function ChatEmptyState(): ReactElement {
    return (
        <Stack className="gap-[3px]">
            <h3 className="text-sm leading-5 text-text-primary">The kitchen is quiet</h3>
            <p className="text-xs leading-normal text-text-secondary">
                Say something to get the dough rising. Ask about music production, finding your way around, or your
                project.
            </p>
        </Stack>
    );
}

function TurnDivider(): ReactElement {
    return (
        <div
            aria-hidden="true"
            className="-mx-3 mt-[7px] mb-[9px] h-px shrink-0 bg-shadow-edge shadow-[0_1px_0_var(--color-light-edge)] forced-colors:bg-[CanvasText]"
        />
    );
}

function isRenderOnlyManualReview(
    continuation: AgentRunPendingEffectRecoveryProjection,
    retainedReviews: readonly RetainedReview[]
): boolean {
    if (continuation.recovery !== 'manual-repair') {
        return false;
    }
    if (continuation.effects.length === 0) {
        return false;
    }
    if (
        !continuation.effects.every(
            (effect) => effect.kind === 'external-effect' && effect.operation === 'renderProjectSections'
        )
    ) {
        return false;
    }
    return retainedReviews.some(
        (review) => review.binding.runId === continuation.runId && review.binding.batchId === continuation.batchId
    );
}

function getRecoveryDescription(manualRepairRequired: boolean): string {
    if (manualRepairRequired) {
        return 'At least one external effect cannot be retried exactly. Inspect its retained details and repair it manually; the project mutation will not replay.';
    }
    return 'Reconcile every receipt-bound external effect without replaying project actions.';
}

function PendingEffectRecoveryCard({
    continuation,
    retainedReviews,
    isGenerating,
    onRecover,
}: {
    continuation: AgentRunPendingEffectRecoveryProjection;
    retainedReviews: readonly RetainedReview[];
    isGenerating: boolean;
    onRecover: (runId: string, batchId: string) => void;
}): ReactElement | null {
    const manualRepairRequired = continuation.recovery === 'manual-repair';
    if (isRenderOnlyManualReview(continuation, retainedReviews)) {
        return null;
    }
    const recoveryDescription = getRecoveryDescription(manualRepairRequired);
    return (
        <div
            key={`${continuation.runId}:${continuation.batchId}`}
            className="rounded-lg border border-edge-sheet bg-amber-500/10 px-3 py-2.5 text-xs"
        >
            <p className="font-medium text-foreground">Committed project change has pending effects</p>
            <p className="mt-1 text-muted-foreground">{recoveryDescription}</p>
            <ul
                className="mt-2 space-y-1 text-muted-foreground"
                aria-label={`Pending effects for batch ${continuation.batchId}`}
            >
                {continuation.effects.map((effect) => (
                    <li key={effect.commandId}>
                        <span className="font-medium text-foreground">{effect.operation}</span>
                        {`: ${effect.reason}`}
                    </li>
                ))}
            </ul>
            {continuation.lastError ? <p className="mt-1 text-destructive">{continuation.lastError}</p> : null}
            {manualRepairRequired ? (
                <p className="mt-2 font-medium text-destructive">Manual repair required</p>
            ) : (
                <Button
                    size="xs"
                    variant="default"
                    className="mt-2 h-7 gap-1.5 text-[11px]"
                    disabled={isGenerating}
                    onClick={() => onRecover(continuation.runId, continuation.batchId)}
                >
                    <RotateCw className="size-3" />
                    Reconcile pending effects
                </Button>
            )}
        </div>
    );
}

function PreparedStemRepairNotice({ recovery }: { recovery: PreparedStemImportManualRepairProjection }): ReactElement {
    return (
        <div
            key={`${recovery.runId}:${recovery.batchId}:prepared-stems`}
            className="rounded-lg border border-edge-sheet bg-destructive/10 px-3 py-2.5 text-xs"
        >
            <p className="font-medium text-foreground">Prepared stem import requires manual repair</p>
            <p className="mt-1 text-muted-foreground">{recovery.reason}</p>
            <p className="mt-2 text-muted-foreground">Retained media: {recovery.audioBufferIds.join(', ')}</p>
        </div>
    );
}

type ChatRecoveryNoticesProps = Pick<
    ChatThreadProps,
    | 'pendingEffectContinuations'
    | 'preparedStemManualRepairs'
    | 'retainedSectionRenderManualReviews'
    | 'handleRecoverPendingEffects'
    | 'setRetainedReviewStatusMessage'
    | 'retainedPreviewCoordinator'
> & {
    isGenerating: boolean;
};

function ChatRecoveryNotices({
    pendingEffectContinuations,
    preparedStemManualRepairs,
    retainedSectionRenderManualReviews,
    handleRecoverPendingEffects,
    setRetainedReviewStatusMessage,
    retainedPreviewCoordinator,
    isGenerating,
}: ChatRecoveryNoticesProps): ReactElement | null {
    if (
        pendingEffectContinuations.length === 0 &&
        preparedStemManualRepairs.length === 0 &&
        retainedSectionRenderManualReviews.length === 0
    ) {
        return null;
    }
    return (
        <Stack className="mt-4 gap-5 first:mt-0">
            {pendingEffectContinuations.map((continuation) => (
                <PendingEffectRecoveryCard
                    key={`${continuation.runId}:${continuation.batchId}`}
                    continuation={continuation}
                    retainedReviews={retainedSectionRenderManualReviews}
                    isGenerating={isGenerating}
                    onRecover={handleRecoverPendingEffects}
                />
            ))}
            {retainedSectionRenderManualReviews.map((review) => (
                <RetainedSectionRenderManualReview
                    key={`${review.binding.runId}:${review.binding.batchId}`}
                    review={review}
                    onStatus={setRetainedReviewStatusMessage}
                    previewCoordinator={retainedPreviewCoordinator}
                />
            ))}
            {preparedStemManualRepairs.map((recovery) => (
                <PreparedStemRepairNotice
                    key={`${recovery.runId}:${recovery.batchId}:prepared-stems`}
                    recovery={recovery}
                />
            ))}
        </Stack>
    );
}

export function ChatThread({
    chatState,
    pendingEffectContinuations,
    preparedStemManualRepairs,
    retainedSectionRenderManualReviews,
    handleConfirmPendingActions,
    handleCancelPendingActions,
    handleProposeSuggestion,
    handleStopRun,
    handleRecoverPendingEffects,
    setRetainedReviewStatusMessage,
    retainedPreviewCoordinator,
    messagesEndRef,
}: ChatThreadProps): ReactElement {
    const changeLines = useChatChangeLines(chatState.messages);
    if (
        chatState.messages.length === 0 &&
        pendingEffectContinuations.length === 0 &&
        preparedStemManualRepairs.length === 0 &&
        retainedSectionRenderManualReviews.length === 0
    ) {
        return <ChatEmptyState />;
    }
    return (
        <Stack className="w-full gap-[3px]">
            {chatState.messages.map((msg, index) => (
                <Fragment key={msg.id}>
                    {msg.role === 'user' && index > 0 ? <TurnDivider /> : null}
                    <ChatMessageItem
                        msg={msg}
                        change={changeLines.get(msg.id)}
                        followsAnswer={msg.role === 'assistant' && chatState.messages[index - 1]?.role === 'assistant'}
                        isGenerating={chatState.isGenerating}
                        onConfirmPendingActions={handleConfirmPendingActions}
                        onCancelPendingActions={handleCancelPendingActions}
                        onProposeSuggestion={handleProposeSuggestion}
                        onStopRun={handleStopRun}
                    />
                </Fragment>
            ))}
            <ChatRecoveryNotices
                pendingEffectContinuations={pendingEffectContinuations}
                preparedStemManualRepairs={preparedStemManualRepairs}
                retainedSectionRenderManualReviews={retainedSectionRenderManualReviews}
                handleRecoverPendingEffects={handleRecoverPendingEffects}
                setRetainedReviewStatusMessage={setRetainedReviewStatusMessage}
                retainedPreviewCoordinator={retainedPreviewCoordinator}
                isGenerating={chatState.isGenerating}
            />
            <div ref={messagesEndRef} className="h-2 w-full shrink-0" />
        </Stack>
    );
}
