import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';

import { KeyboardSplit } from '../components/KeyboardSplit';

import { YeastPreviewSurface } from './YeastPreviewSurface';

import type { YeastPanelModel } from './useYeastPanel';

export function YeastNotesSection({ panel }: { panel: YeastPanelModel }): ReactElement {
    const { state, previewBinding, soundingNotes, setSoundingNotes } = panel;

    return (
        <Stack gap={2}>
            <section aria-label="Note activity" className="yeast-window min-w-0 rounded-lg p-2">
                <h3 className="mb-1 text-dense font-medium text-foreground">Note activity</h3>
                <KeyboardSplit height={32} soundingNotes={soundingNotes} />
            </section>
            <YeastPreviewSurface
                scope={previewBinding.scope}
                unavailableReason={previewBinding.unavailableReason}
                processors={state.processors}
                runtimeStatus={state.runtimeStatus}
                runtimeError={state.runtimeError}
                onSoundingNotesChange={setSoundingNotes}
            />
        </Stack>
    );
}
