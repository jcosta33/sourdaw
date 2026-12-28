import { type ReactElement, useSyncExternalStore } from 'react';

import { Check, RotateCw, SkipForward, Square, Undo2, X } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { captureProjectRevision, subscribeToCrdtChanges } from '#/modules/CrdtDocument/useCases';

import { pendingActionConfirmationStore } from '../../../stores/pendingActionConfirmationStore';
import { chooseVibeBriefReading } from '../../../useCases/chooseVibeBriefReading';
import { getAgentApprovalView } from '../../../useCases/getAgentApprovalView';
import { listMeasuredPreviewAuditionTargetIds } from '../../../useCases/listMeasuredPreviewAuditionTargetIds';
import { reproposePendingChatActions } from '../../../useCases/reproposePendingChatActions';
import { revertVibeRun } from '../../../useCases/revertVibeRun';
import { skipPendingVibeBatch } from '../../../useCases/skipPendingVibeBatch';
import { AnswerEvidenceDisclosure } from '../../components/AnswerEvidenceDisclosure';
import { BriefReadingChoices } from '../../components/BriefReadingChoices';
import { MeasuredPreviewAudition } from '../MeasuredPreviewAudition';

import { type ChatMessageItemProps } from './chatMessageItemProps';

type Approval = ReturnType<typeof getAgentApprovalView>;

function ChatMessageEvidence({ message }: { message: ChatMessageItemProps['msg'] }): ReactElement | null {
    if (!message.answerEvidence) {
        return null;
    }
    return <AnswerEvidenceDisclosure evidence={message.answerEvidence} />;
}

function ChatMessageSuggestionAction({
    msg,
    isGenerating,
    onProposeSuggestion,
}: ChatMessageItemProps): ReactElement | null {
    const suggestion = msg.answerSuggestion;
    if (suggestion === undefined) {
        return null;
    }
    return (
        <Row gap={2} className="mt-2">
            <Button
                size="xs"
                variant="default"
                onClick={() => onProposeSuggestion(msg.id)}
                aria-label={`Propose ${suggestion.recipeTitle} for ${suggestion.targetName}`}
                disabled={isGenerating}
                className="h-7 gap-1.5 text-[11px]"
            >
                Propose this
            </Button>
        </Row>
    );
}

function StopMeasuringAction({ msg, onStopRun }: Pick<ChatMessageItemProps, 'msg' | 'onStopRun'>): ReactElement | null {
    const stoppableRunId = msg.stoppableRunId;
    if (stoppableRunId === undefined) {
        return null;
    }
    return (
        <Row gap={2} className="mt-2">
            <Button
                size="xs"
                variant="ghost"
                onClick={() => onStopRun(stoppableRunId)}
                aria-label="Stop measuring"
                className="h-7 gap-1.5 text-[11px]"
            >
                <Square className="size-3 fill-current" />
                Stop
            </Button>
        </Row>
    );
}

function MetricGoalVerification({ approval }: { approval: Approval }): ReactElement | null {
    if (approval === null) {
        return null;
    }
    return (
        <div aria-label="Metric goal verification">
            <p>{`Objective verification: ${approval.metricGoals.status}`}</p>
            {approval.metricGoals.reason === null ? null : <p>{approval.metricGoals.reason}</p>}
            <ul>
                {approval.metricGoals.criteria.map((criterion) => (
                    <li key={`${criterion.stepId}:${criterion.goalId}`}>{criterion.criterionText}</li>
                ))}
            </ul>
        </div>
    );
}

function PendingPreviewAudition({ approval }: { approval: Approval }): ReactElement | null {
    if (approval === null || approval.status !== 'proposed') {
        return null;
    }
    if (listMeasuredPreviewAuditionTargetIds(approval.confirmationId).length === 0) {
        return null;
    }
    return (
        // The chat has no partial selection, so the comparison covers every intent group.
        <MeasuredPreviewAudition
            confirmationId={approval.confirmationId}
            selectedIntentGroupIds={approval.intentGroups.map((group) => group.id)}
            surface="chat"
        />
    );
}

function PendingActionButtons({
    pendingConfirmationId,
    approval,
    onConfirmPendingActions,
    onCancelPendingActions,
}: Pick<ChatMessageItemProps, 'onConfirmPendingActions' | 'onCancelPendingActions'> & {
    pendingConfirmationId: string;
    approval: Approval;
}): ReactElement {
    const skipAvailable = approval?.skip.available === true;
    const readings = approval?.readings ?? [];
    return (
        <Row gap={2} className="mt-3 border-t border-emerald-500/20 pt-2">
            <Button
                size="xs"
                variant="default"
                onClick={() => onConfirmPendingActions(pendingConfirmationId)}
                aria-label="Confirm pending actions"
                disabled={approval?.canConfirm !== true}
                className="h-7 gap-1.5 text-[11px]"
            >
                <Check className="size-3" />
                Confirm
            </Button>
            {skipAvailable ? (
                <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                        void skipPendingVibeBatch({ confirmationId: pendingConfirmationId });
                    }}
                    aria-label="Skip batch"
                    className="h-7 gap-1.5 text-[11px]"
                >
                    <SkipForward className="size-3" />
                    Skip batch
                </Button>
            ) : null}
            <BriefReadingChoices
                readings={readings}
                onChoose={(readingId) => {
                    void chooseVibeBriefReading({ confirmationId: pendingConfirmationId, readingId });
                }}
            />
            <Button
                size="xs"
                variant="ghost"
                onClick={() => onCancelPendingActions(pendingConfirmationId)}
                aria-label={skipAvailable ? 'Stop run' : 'Cancel pending actions'}
                className="h-7 gap-1.5 text-[11px]"
            >
                <X className="size-3" />
                {skipAvailable ? 'Stop run' : 'Cancel'}
            </Button>
            <Button
                size="xs"
                variant="ghost"
                aria-label="Re-preview pending actions"
                disabled={approval?.rePreview.available !== true}
                onClick={() => {
                    void reproposePendingChatActions({ confirmationId: pendingConfirmationId });
                }}
            >
                Re-preview
            </Button>
        </Row>
    );
}

function PendingActionControls({
    msg,
    onConfirmPendingActions,
    onCancelPendingActions,
}: Pick<ChatMessageItemProps, 'msg' | 'onConfirmPendingActions' | 'onCancelPendingActions'>): ReactElement | null {
    const pendingConfirmationId =
        msg.pendingActionConfirmationStatus === 'proposed' ? msg.pendingActionConfirmationId : undefined;
    if (!pendingConfirmationId) {
        return null;
    }
    return (
        <ActivePendingActionControls
            pendingConfirmationId={pendingConfirmationId}
            onConfirmPendingActions={onConfirmPendingActions}
            onCancelPendingActions={onCancelPendingActions}
        />
    );
}

function ActivePendingActionControls({
    pendingConfirmationId,
    onConfirmPendingActions,
    onCancelPendingActions,
}: Pick<ChatMessageItemProps, 'onConfirmPendingActions' | 'onCancelPendingActions'> & {
    pendingConfirmationId: string;
}): ReactElement {
    'use no memo';

    useSyncExternalStore(subscribeToCrdtChanges, captureProjectRevision);
    const pendingState = useStore(pendingActionConfirmationStore);
    let approval: Approval = null;
    if (pendingState.confirmations.some((confirmation) => confirmation.id === pendingConfirmationId)) {
        approval = getAgentApprovalView({ confirmationId: pendingConfirmationId });
    }
    return (
        <>
            <MetricGoalVerification approval={approval} />
            <PendingPreviewAudition approval={approval} />
            <PendingActionButtons
                pendingConfirmationId={pendingConfirmationId}
                approval={approval}
                onConfirmPendingActions={onConfirmPendingActions}
                onCancelPendingActions={onCancelPendingActions}
            />
        </>
    );
}

function RevertRunAction({
    msg,
    isGenerating,
}: Pick<ChatMessageItemProps, 'msg' | 'isGenerating'>): ReactElement | null {
    const revertRunId = msg.vibeRunRevert?.runId;
    if (revertRunId === undefined) {
        return null;
    }
    return (
        <Stack gap={1} className="mt-3 border-t border-emerald-500/20 pt-2">
            <p className="text-[11px] text-muted-foreground">
                Revert run undoes every applied batch together; the production brief stays as written.
            </p>
            <Row gap={2}>
                <Button
                    size="xs"
                    variant="default"
                    onClick={() => {
                        void revertVibeRun({ runId: revertRunId });
                    }}
                    aria-label="Revert run"
                    disabled={isGenerating}
                    className="h-7 gap-1.5 text-[11px]"
                >
                    <Undo2 className="size-3" />
                    Revert run
                </Button>
            </Row>
        </Stack>
    );
}

function RetryMissingRendersAction({
    msg,
    onConfirmPendingActions,
}: Pick<ChatMessageItemProps, 'msg' | 'onConfirmPendingActions'>): ReactElement | null {
    const retryableFollowUpId =
        msg.pendingActionFollowUpStatus === 'retryable' ? msg.pendingActionConfirmationId : undefined;
    if (!retryableFollowUpId) {
        return null;
    }
    return (
        <Row gap={2} className="mt-3 border-t border-emerald-500/20 pt-2">
            <Button
                size="xs"
                variant="default"
                onClick={() => onConfirmPendingActions(retryableFollowUpId)}
                aria-label="Retry missing section renders"
                className="h-7 gap-1.5 text-[11px]"
            >
                <RotateCw className="size-3" />
                Retry renders
            </Button>
        </Row>
    );
}

export function ChatMessageActions(props: ChatMessageItemProps): ReactElement {
    return (
        <>
            <ChatMessageEvidence message={props.msg} />
            <ChatMessageSuggestionAction {...props} />
            <StopMeasuringAction msg={props.msg} onStopRun={props.onStopRun} />
            <PendingActionControls
                msg={props.msg}
                onConfirmPendingActions={props.onConfirmPendingActions}
                onCancelPendingActions={props.onCancelPendingActions}
            />
            <RevertRunAction msg={props.msg} isGenerating={props.isGenerating} />
            <RetryMissingRendersAction msg={props.msg} onConfirmPendingActions={props.onConfirmPendingActions} />
        </>
    );
}
