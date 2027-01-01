import { type ReactElement, type RefCallback } from 'react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { type KneadClipState, type PitchContour } from '#/modules/Knead/stores';
import { updateClipKneadState } from '#/modules/Knead/useCases';
import { setProjectKeyRoot, setProjectScaleName } from '#/modules/Project/useCases';
import { KEY_NAMES, SCALE_NAMES, getScaleLabel } from '#/utils/Music/MusicalScale';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { buildPitchCommitAction, correctPitchToScale } from '../kneadEdits';

type KneadEditorToolbarProps = {
    clipId: string;
    hasKnead: boolean;
    kneadState: KneadClipState | undefined;
    contour: PitchContour | undefined;
    keyRoot: number;
    scaleName: string;
    zoom: number;
    onZoomChange: (zoom: number) => void;
    /** The commit button is gone once the commit has worked. */
    commitButtonRef: RefCallback<HTMLButtonElement>;
};

type KneadBlobClipState = Omit<KneadClipState, 'retuneSpeedMs' | 'humanizePercent' | 'formantPreserve'> & {
    retuneSpeedMs?: number;
    humanizePercent?: number;
    formantPreserve?: boolean;
};

type KneadBlobControlsProps = {
    clipId: string;
    kneadState: KneadBlobClipState;
    keyRoot: number;
    scaleName: string;
};

type KneadCommitControlsProps = {
    clipId: string;
    hasKnead: boolean;
    kneadState: KneadClipState | undefined;
    contour: PitchContour | undefined;
    zoom: number;
    onZoomChange: (zoom: number) => void;
    commitButtonRef: RefCallback<HTMLButtonElement>;
};

type KneadStateControlProps = {
    clipId: string;
    kneadState: KneadBlobClipState;
};

type KneadScaleControlsProps = {
    clipId: string;
    keyRoot: number;
    scaleName: string;
};

const KneadRetuneControl = ({ clipId, kneadState }: KneadStateControlProps): ReactElement => (
    <Row gap={2} className="min-w-26">
        <span className="text-[10px] uppercase font-bold text-muted-foreground w-12 shrink-0 text-right">Retune</span>
        <Slider
            className="w-24 min-w-12"
            aria-label="Retune speed"
            value={[kneadState.retuneSpeedMs ?? 25]}
            min={0}
            max={200}
            onValueChange={([val]) => updateClipKneadState(clipId, (state) => ({ ...state, retuneSpeedMs: val ?? 25 }))}
        />
    </Row>
);

const KneadScaleControls = ({ clipId, keyRoot, scaleName }: KneadScaleControlsProps): ReactElement => (
    <Row gap={3} shrink={false}>
        <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Scale</p>
        <Row gap={1}>
            <DawCompactSelect
                size="sm"
                tone="overlay"
                value={keyRoot}
                onChange={(event) => setProjectKeyRoot(parseInt(event.target.value))}
                aria-label="Root note"
            >
                {KEY_NAMES.map((name, index) => (
                    <option key={name} value={index} className="bg-surface-elevated text-foreground">
                        {name}
                    </option>
                ))}
            </DawCompactSelect>
            <DawCompactSelect
                size="sm"
                tone="overlay"
                value={scaleName}
                onChange={(event) => setProjectScaleName(event.target.value)}
                aria-label="Scale"
            >
                {SCALE_NAMES.map((name) => (
                    <option key={name} value={name} className="bg-surface-elevated text-foreground">
                        {getScaleLabel(name)}
                    </option>
                ))}
            </DawCompactSelect>
        </Row>
        <Button
            variant="ghost"
            size="xs"
            className="h-7 px-2 text-[11px] font-semibold hover:bg-accent-primary/10 hover:text-accent-primary ml-2"
            onClick={() => correctPitchToScale(clipId, keyRoot, scaleName)}
        >
            Correct All
        </Button>
    </Row>
);

const KneadHumanizeControls = ({ clipId, kneadState }: KneadStateControlProps): ReactElement => (
    <>
        <Row gap={2} className="min-w-26">
            <span className="text-[10px] uppercase font-bold text-muted-foreground w-12 shrink-0 text-right">
                Human
            </span>
            <Slider
                className="w-24 min-w-12"
                aria-label="Humanize"
                value={[kneadState.humanizePercent ?? 40]}
                min={0}
                max={100}
                step={1}
                onValueChange={([val]) =>
                    updateClipKneadState(clipId, (state) => ({ ...state, humanizePercent: val ?? 40 }))
                }
            />
        </Row>
        <Row gap={2} shrink={false} className="px-3 border-l border-border">
            <DawCompactCheckbox
                checked={kneadState.formantPreserve ?? true}
                onChange={(event) =>
                    updateClipKneadState(clipId, (state) => ({
                        ...state,
                        formantPreserve: event.target.checked,
                    }))
                }
                id="formant-toggle"
            />
            <label
                htmlFor="formant-toggle"
                className="text-[10px] uppercase font-bold text-muted-foreground cursor-pointer"
            >
                Formants
            </label>
        </Row>
    </>
);

const KneadEditorBlobControls = ({ clipId, kneadState, keyRoot, scaleName }: KneadBlobControlsProps): ReactElement => (
    <>
        <KneadRetuneControl clipId={clipId} kneadState={kneadState} />
        <div className="h-4 w-[1px] shrink-0 bg-border mx-1" />
        <KneadScaleControls clipId={clipId} keyRoot={keyRoot} scaleName={scaleName} />
        <KneadHumanizeControls clipId={clipId} kneadState={kneadState} />
    </>
);

const KneadEditorCommitControls = ({
    clipId,
    hasKnead,
    kneadState,
    contour,
    zoom,
    onZoomChange,
    commitButtonRef,
}: KneadCommitControlsProps): ReactElement => {
    // Knead is a non-destructive edit until it is baked. `commitPitchEdit` renders
    // the blob pitch offsets into a new audio file and repoints the clip at it.
    // Gated on the contour rather than on the blobs: the commit drops the whole
    // analysis, so the control returns only after a fresh analysis of the rendered
    // audio. `hasKnead` belongs in the gate, not just in the enclosing panel.
    const canCommitPitchEdit = hasKnead && (contour?.points.length ?? 0) > 0 && (kneadState?.blobs.length ?? 0) > 0;
    const handleCommitPitchEdit = (): void => {
        const action = buildPitchCommitAction(clipId, contour, kneadState, canCommitPitchEdit);
        if (!action) {
            notifyUser("Can't commit the pitch edit: the analysis holds no usable notes.", 'warning');
            return;
        }
        // The action handler notifies the user on render failure and rethrows, so
        // the rejection is logged here instead of surfacing as an unhandled one.
        void executeUserAppAction(action).catch((error: unknown) => {
            logger.warn('Pitch commit failed', error);
        });
    };
    return (
        <Row gap={2} className={canCommitPitchEdit ? 'ml-auto min-w-48' : 'ml-auto min-w-21'}>
            {canCommitPitchEdit ? (
                <Button
                    ref={commitButtonRef}
                    variant="default"
                    size="xs"
                    className="h-7 px-2 text-[11px] font-semibold"
                    onClick={handleCommitPitchEdit}
                >
                    Bounce & Commit
                </Button>
            ) : null}
            <span className="text-[10px] uppercase font-bold text-muted-foreground shrink-0">Zoom</span>
            <Slider
                className="w-24 min-w-12"
                aria-label="Zoom"
                value={[zoom * 100]}
                min={50}
                max={400}
                step={10}
                onValueChange={([val]) => onZoomChange((val ?? 100) / 100)}
            />
        </Row>
    );
};

export const KneadEditorToolbar = ({
    clipId,
    hasKnead,
    kneadState,
    contour,
    keyRoot,
    scaleName,
    zoom,
    onZoomChange,
    commitButtonRef,
}: KneadEditorToolbarProps): ReactElement => (
    <Row gap={3} className="h-[38px] shrink-0 border-b bg-surface-base px-4">
        {hasKnead && kneadState && kneadState.blobs.length > 0 ? (
            <KneadEditorBlobControls clipId={clipId} kneadState={kneadState} keyRoot={keyRoot} scaleName={scaleName} />
        ) : null}
        <KneadEditorCommitControls
            clipId={clipId}
            hasKnead={hasKnead}
            kneadState={kneadState}
            contour={contour}
            zoom={zoom}
            onZoomChange={onZoomChange}
            commitButtonRef={commitButtonRef}
        />
    </Row>
);
