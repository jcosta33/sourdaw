import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';

/** The question asked once after a hosted provider is saved under Automatic. */
export type HostedBackendQuestion = {
    identity: string;
    providerLabel: string;
};

type HostedBackendQuestionPromptProps = {
    providerLabel: string;
    onKeep: () => void;
    onUse: () => void;
};

export function HostedBackendQuestionPrompt({
    providerLabel,
    onKeep,
    onUse,
}: HostedBackendQuestionPromptProps): ReactElement {
    return (
        <div
            role="group"
            aria-labelledby="hosted-ai-backend-question"
            className="mt-2 rounded-sm border border-border bg-surface-inset/50 p-2.5"
        >
            <p id="hosted-ai-backend-question" className="text-caption leading-relaxed text-text-secondary">
                Automatic never sends requests to a hosted provider. Use {providerLabel} for AI requests?
            </p>
            <div className="mt-2 flex items-center justify-end gap-2">
                <Button type="button" variant="default" size="sm" lamp={false} onClick={onKeep}>
                    Keep Automatic
                </Button>
                <Button type="button" variant="primary" size="sm" onClick={onUse}>
                    Use hosted provider
                </Button>
            </div>
        </div>
    );
}
