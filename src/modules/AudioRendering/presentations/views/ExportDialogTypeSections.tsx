import { type ReactElement } from 'react';

import { RadioGroup } from 'radix-ui';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';

import { AUDIO_EXPORT_LABELS } from '../../useCases/audioExportLabels';

import { type ExportMode } from './exportDialogDraft';
import { type ExportDialogViewData } from './exportDialogViewData';
import { type ExportDialogDraftModel } from './useExportDialogDraft';

type ExportKind = {
    value: ExportMode;
    name: string;
    testId?: string;
};

const EXPORT_KINDS: readonly ExportKind[] = [
    {
        value: 'mixdown',
        name: AUDIO_EXPORT_LABELS.mixdown,
        testId: 'export-mode-mixdown',
    },
    {
        value: 'stems',
        name: 'Stems',
        testId: 'export-mode-stems',
    },
    {
        value: 'render-to-clip',
        name: 'Render to clip',
    },
];

export const ExportTypeSection = ({
    draft,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    exporting: boolean;
}): ReactElement => (
    <RadioGroup.Root
        asChild
        aria-label="Export type"
        value={draft.mode}
        disabled={exporting}
        onValueChange={(value) => {
            const chosen = EXPORT_KINDS.find((kind) => kind.value === value);
            if (chosen) {
                draft.setMode(chosen.value);
            }
        }}
    >
        <DawKeySlot size="panel" columns={{ most: 3, minWidth: 100 }}>
            {EXPORT_KINDS.map((kind) => (
                <RadioGroup.Item key={kind.value} value={kind.value} asChild>
                    <Button variant="segment" size="sm" className="h-6" data-testid={kind.testId}>
                        {kind.name}
                    </Button>
                </RadioGroup.Item>
            ))}
        </DawKeySlot>
    </RadioGroup.Root>
);

export const TargetTrackSection = ({
    draft,
    view,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    view: ExportDialogViewData;
    exporting: boolean;
}): ReactElement => {
    const targetId = draft.renderTargetTrackId;
    const missing = targetId !== 'new' && !view.audioTracks.some((t) => t.id === targetId);

    return (
        <DawDialogSection title="Target Track" detail="Where to place the rendered audio clip.">
            <DawCompactSelect
                value={targetId}
                onChange={(e) => draft.setRenderTargetTrackId(e.target.value)}
                disabled={exporting}
                aria-label="Target track"
                size="md"
                className="w-full"
            >
                <option value="new">New audio track</option>
                {view.audioTracks.map((t) => (
                    <option key={t.id} value={t.id}>
                        {t.name || t.id}
                    </option>
                ))}
                {/* Without an option of its own, a deleted target would be shown as the first choice. */}
                {missing ? (
                    <option value={targetId} disabled>
                        Missing track
                    </option>
                ) : null}
            </DawCompactSelect>
        </DawDialogSection>
    );
};
