import { type ReactElement, useState, useEffect } from 'react';

import { Check, MessageSquare, Undo2, X } from 'lucide-react';

import { DawUtilityPanel } from '#/components/daw/DawUtilityPanel';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { openAnswerInChat, type OpenAnswerInChatResult } from '../../useCases/aiPanelActions/openAnswerInChat';
import { undoLastAction } from '../../useCases/aiPanelActions/undoLastAction';
import { type AiChangeNotification } from '../../useCases/notifyAiChange';
import { subscribeAiChangeNotification } from '../../useCases/subscribeAiChangeNotification';

const STALE_ANSWER_NOTICES: Record<Exclude<OpenAnswerInChatResult, 'opened'>, string> = {
    'project-switched': 'This answer was about another project, so it was not added to this chat. Ask again here.',
    'project-changed':
        'The project changed after this answer, so it was not added to the chat. Ask again for an answer about the project as it is now.',
};

/** Repeated detail lines keep distinct keys by counting the copies before each. */
function keyDetailRows(changeId: string, details: readonly string[]): { detail: string; key: string }[] {
    return details.map((detail, detail_position) => {
        const occurrence = details
            .slice(0, detail_position)
            .filter((previous_detail) => previous_detail === detail).length;
        return { detail, key: `${changeId}-${detail}-${occurrence}` };
    });
}

export const AiChangeToast = (): ReactElement | null => {
    const [changes, setChanges] = useState<AiChangeNotification[]>([]);

    useEffect(() => {
        const handler = (change: AiChangeNotification) => {
            setChanges((prev) => [...prev, change]);
        };
        return subscribeAiChangeNotification(handler);
    }, []);

    useEffect(() => {
        // An answer is something to read, not a confirmation to glance at, so it stays until dismissed.
        if (changes.length === 0 || changes[0]!.kind === 'answer') {
            return undefined;
        }
        const timer = setTimeout(() => {
            setChanges((prev) => prev.slice(1));
        }, 5000);
        return () => clearTimeout(timer);
    }, [changes]);

    if (changes.length === 0) {
        return null;
    }

    const latest = changes[0]!;
    const isAppliedChange = latest.kind === 'applied-change';
    const isAnswer = latest.kind === 'answer';
    // A long answer is clamped here; "Open in chat" shows it whole.
    const summaryClassName = cn('text-xs font-medium text-foreground', isAnswer && 'line-clamp-4 whitespace-pre-line');
    const dismissLatest = () => setChanges((prev) => prev.slice(1));
    // A stale answer gives way to a notice saying why it was not opened; that notice times out as any notice does.
    const replaceLatestWithNotice = (summary: string) =>
        setChanges((prev) => [
            { id: `${latest.id}-stale`, summary, details: [], timestamp: Date.now(), kind: 'notice' },
            ...prev.slice(1),
        ]);
    const detailRows = keyDetailRows(latest.id, latest.details);

    return (
        <DawUtilityPanel
            className="fixed bottom-16 right-4 z-50 w-72 p-3 animate-in slide-in-from-right-5"
            role="status"
            aria-live="polite"
            data-bottom-right-window=""
        >
            <Row align="start" gap={2}>
                {isAppliedChange ? (
                    <Row
                        justify="center"
                        shrink={false}
                        className="mt-0.5 size-5 rounded-full bg-[var(--color-state-success)]/(--label-tint-share)"
                    >
                        <Check className="size-3 text-[var(--color-state-success)]" />
                    </Row>
                ) : null}
                <div className="flex-1 min-w-0">
                    <p className={summaryClassName}>{latest.summary}</p>
                    {latest.details.length > 0 ? (
                        <Stack gap={0.5} className="mt-1">
                            {detailRows.map((detail_row) => (
                                <p key={detail_row.key} className="text-[10px] text-muted-foreground">
                                    {detail_row.detail}
                                </p>
                            ))}
                        </Stack>
                    ) : null}
                    <Row align="stretch" gap={1} className="mt-2">
                        {isAppliedChange ? (
                            <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                    undoLastAction();
                                    dismissLatest();
                                }}
                            >
                                <Undo2 className="size-3 mr-1" /> Undo
                            </Button>
                        ) : null}
                        {latest.kind === 'answer' ? (
                            <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                    const opened = openAnswerInChat(latest.answer);
                                    if (opened === 'opened') {
                                        dismissLatest();
                                        return;
                                    }
                                    replaceLatestWithNotice(STALE_ANSWER_NOTICES[opened]);
                                }}
                            >
                                <MessageSquare className="size-3 mr-1" /> Open in chat
                            </Button>
                        ) : null}
                        <Button variant="ghost" size="xs" onClick={dismissLatest}>
                            <X className="size-3 mr-1" /> Dismiss
                        </Button>
                    </Row>
                </div>
            </Row>
        </DawUtilityPanel>
    );
};
