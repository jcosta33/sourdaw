import { type ReactElement, useState } from 'react';

import { AlertTriangle } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { type AutoSaveFailureState } from '../hooks/useAutoSaveHealth';

type AutoSaveFailureBannerProps = {
    health: AutoSaveFailureState;
    onExportProjectFile: () => Promise<unknown>;
};

function describeAutoSaveFailure(health: AutoSaveFailureState): { body: string; heading: string } {
    const heading = "Recent changes aren't being saved";
    if (health.reason === 'quota') {
        return {
            heading,
            body: "Browser storage is full, so background saving keeps failing. Export a project file to keep your work safe. Freeing space in browser storage (such as rendered or temporary audio) may also help — Sourdaw won't delete anything automatically.",
        };
    }
    return {
        heading,
        body: `Background saving keeps failing (${health.errorMessage}), so recent edits may not survive a restart. Export a project file to keep your work safe.`,
    };
}

/**
 * Persistent, non-modal warning when background CRDT saving has failed
 * repeatedly. Cleared automatically on the next successful save or when the
 * project closes, and offers an immediate file export so the musician can
 * rescue their work.
 */
export const AutoSaveFailureBanner = ({ health, onExportProjectFile }: AutoSaveFailureBannerProps): ReactElement => {
    const { heading, body } = describeAutoSaveFailure(health);
    const [exportPending, setExportPending] = useState(false);

    const handleExport = (): void => {
        if (exportPending) {
            return;
        }
        setExportPending(true);
        void onExportProjectFile()
            .catch(() => undefined)
            .finally(() => {
                setExportPending(false);
            });
    };

    return (
        <Row
            align="start"
            gap={2}
            role="alert"
            data-testid="autosave-failure-banner"
            className="shrink-0 bg-[var(--color-state-danger)]/10 px-3 py-2"
        >
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--color-state-danger)]" aria-hidden="true" />
            <Stack gap={0.5} grow>
                <p className="text-xs font-semibold text-foreground">{heading}</p>
                <p className="text-xs text-muted-foreground">{body}</p>
            </Stack>
            <Button
                variant="default"
                size="sm"
                type="button"
                className="mt-0.5 shrink-0 self-start"
                disabled={exportPending}
                onClick={handleExport}
            >
                Export Project File
            </Button>
        </Row>
    );
};
