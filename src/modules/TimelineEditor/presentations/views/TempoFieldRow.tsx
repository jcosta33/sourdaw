import { type ReactElement } from 'react';

import { Lock } from 'lucide-react';

import { ValueField } from '#/components/daw/ValueField';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

import { type TempoEditorState } from '../hooks/useTempoEditorState';

import { describeTempoField } from './describeTempoField';

const TEMPO_FIELD_DESCRIPTION_ID = 'tempo-field-description';
// The name stays stable for voice control; the tooltip, description, read-only state, badge and
// live status carry the changing map and lock context.
const TEMPO_FIELD_LABEL = 'Tempo BPM';

/** Tap tempo writes through the same field as the number, so it refuses wherever the field does. */
const TapTempoButton = ({ time, lockedHint }: { time: TempoEditorState; lockedHint: string }): ReactElement => {
    const editable = time.tempoField.editable;

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="default"
                    size="sm"
                    onClick={() => {
                        if (!editable) {
                            return;
                        }
                        time.handleTapTempo();
                    }}
                    aria-label="Tap tempo"
                    // It stays live during playback, the state tap tempo is most for; under a lock
                    // it is visibly unavailable without dropping keyboard focus.
                    aria-disabled={!editable || undefined}
                    // Under a lock it neither brightens nor presses in.
                    className="ml-auto aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:daw-key aria-disabled:active:daw-key aria-disabled:hover:[--key-text:var(--color-text-secondary)] aria-disabled:active:[--key-text:var(--color-text-secondary)]"
                >
                    Tap
                </Button>
            </TooltipTrigger>
            <TooltipContent>{editable ? 'Tap to set tempo' : lockedHint}</TooltipContent>
        </Tooltip>
    );
};

/** The tempo value field, why it is locked, and tap tempo. */
export const TempoFieldRow = ({ time }: { time: TempoEditorState }): ReactElement => {
    const tempoField = time.tempoField;
    const text = describeTempoField(tempoField);

    return (
        <Row gap={2}>
            <span id={TEMPO_FIELD_DESCRIPTION_ID} className="sr-only">
                {text.description}
            </span>
            <Tooltip>
                <TooltipTrigger asChild>
                    <div data-testid="transport-tempo-bpm" className="min-w-24 shrink-0">
                        <ValueField
                            value={tempoField.tempo}
                            onChange={time.setTempoValue}
                            onReset={time.resetTempoValue ?? undefined}
                            readOnly={!tempoField.editable}
                            ariaLabel={TEMPO_FIELD_LABEL}
                            ariaDescribedBy={text.description === '' ? undefined : TEMPO_FIELD_DESCRIPTION_ID}
                            commitMode="release"
                            min={tempoField.minTempo}
                            max={tempoField.maxTempo}
                            step={1}
                            fineStep={0.01}
                            unit=" BPM"
                        />
                    </div>
                </TooltipTrigger>
                <TooltipContent>{text.hint}</TooltipContent>
            </Tooltip>
            {text.lockBadge === null ? null : (
                <Row
                    as="span"
                    gap={0.5}
                    className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground"
                    data-testid="tempo-lock-reason"
                >
                    <Lock className="size-2.5" aria-hidden="true" />
                    {text.lockBadge}
                </Row>
            )}
            <TapTempoButton time={time} lockedHint={text.hint} />
        </Row>
    );
};
