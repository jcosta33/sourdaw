import { type ReactElement } from 'react';

import { RadioGroup } from 'radix-ui';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { AUDIO_EXPORT_LABELS } from '../../useCases/audioExportLabels';

import { type ExportMode } from './exportDialogDraft';
import { type ExportDialogViewData } from './exportDialogViewData';
import { type ExportDialogDraftModel } from './useExportDialogDraft';

type ExportKind = {
    value: ExportMode;
    accessibleName: string;
    name: string;
    detail: string;
    testId?: string;
};

const EXPORT_KINDS: readonly ExportKind[] = [
    {
        value: 'mixdown',
        accessibleName: `${AUDIO_EXPORT_LABELS.mixdown} ${AUDIO_EXPORT_LABELS.mixdownDetail}`,
        name: AUDIO_EXPORT_LABELS.mixdown,
        detail: AUDIO_EXPORT_LABELS.mixdownNickname,
        testId: 'export-mode-mixdown',
    },
    {
        value: 'stems',
        accessibleName: 'Stems (Slices)',
        name: 'Stems',
        detail: 'Slices',
        testId: 'export-mode-stems',
    },
    {
        value: 'render-to-clip',
        accessibleName: 'Render to clip (Inline)',
        name: 'Render to clip',
        detail: 'Inline',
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
        <DawKeySlot fullWidth>
            {EXPORT_KINDS.map((kind) => (
                <RadioGroup.Item key={kind.value} value={kind.value} asChild>
                    <Button variant="segment" size="sm" aria-label={kind.accessibleName} data-testid={kind.testId}>
                        {kind.name}
                        {/* Too narrow for both words, the keys would run into one another. */}
                        <span
                            className={cn(
                                'hidden text-caption @min-[440px]:inline',
                                exporting && READABLE_WHEN_UNAVAILABLE_CLASS_NAME
                            )}
                        >
                            {kind.detail}
                        </span>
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
