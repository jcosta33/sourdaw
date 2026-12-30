import { type FocusEvent, type ReactElement, type RefObject } from 'react';

import { Row, Stack } from '#/components/layout';
import { logger } from '#/infra/logger/appLogger';
import {
    setNoteVelocity,
    setNoteVelocities,
    setNotePressure,
    setNoteSlide,
    setNotePitchBend,
    toggleStepRecordingForClip,
    type projectPianoRollTakeNotes,
} from '#/modules/MIDI/useCases';
import { setProjectKeyRoot, setProjectScaleName } from '#/modules/Project/useCases';
import { DEFAULT_NOTE_VELOCITY, HIGH_RESOLUTION_MAX, MAX_MIDI_DATA_7BIT, PITCH_BEND_CENTER } from '#/utils/midiData';
import { cn } from '#/utils/Styles/cn';

import { type MidiNote } from '../../../../models/MidiNoteViewTypes';
import { editPianoRollTakeNote } from '../../../helpers/editPianoRollTakeNote';
import { PITCH_RAIL_WIDTH } from '../../../helpers/pianoRollConstants';
import { NotePropertyLane } from '../../AutomationLane/NotePropertyLane';
import { type NotePropertyWriter } from '../../AutomationLane/notePropertyLane/notePropertyLaneModel';
import { PianoRollCanvas } from '../PianoRollCanvas';
import { PianoRollContextMenu } from '../PianoRollContextMenu';
import { PianoRollNoteNavigator } from '../PianoRollNoteNavigator';
import { PianoRollToolbar } from '../PianoRollToolbar';

import { PianoRollKeyRail } from './PianoRollKeyRail';
import { PianoRollPlayhead } from './PianoRollPlayhead';
import { type PianoRollExpressionLaneName, type PianoRollViewSurface } from './usePianoRollViewSurface';

type PianoRollTakeNotes = ReturnType<typeof projectPianoRollTakeNotes>;

type PianoRollExpressionLaneProps = {
    activeExpressionLane: PianoRollExpressionLaneName;
    clipId: string;
    notes: MidiNote[];
    takeProjections: Map<string, PianoRollTakeNotes>;
    trackId: string;
    selectedNoteIds: Set<string>;
    openedClipNotes: Record<string, MidiNote[]> | undefined;
    beatWidth: number;
    contentWidth: number;
    expressionScrollRef: RefObject<HTMLDivElement | null>;
};

function updateFrozenExpressionValue(
    takeProjections: Map<string, PianoRollTakeNotes>,
    viewId: string,
    value: number,
    lane: PianoRollExpressionLaneName
): void {
    const projection = [...takeProjections.values()].find((candidate) => candidate.ownersByViewId.has(viewId));
    if (!projection) {
        return;
    }
    let change: Partial<Pick<MidiNote, 'velocity' | 'pressure' | 'slide' | 'pitchBend'>>;
    if (lane === 'velocity') {
        change = { velocity: value };
    } else if (lane === 'pressure') {
        change = { pressure: value };
    } else if (lane === 'slide') {
        change = { slide: value };
    } else {
        change = {
            pitchBend: Math.round((value / MAX_MIDI_DATA_7BIT) * HIGH_RESOLUTION_MAX) - PITCH_BEND_CENTER,
        };
    }
    void editPianoRollTakeNote(projection, viewId, change).catch((error) =>
        logger.warn('Could not edit selected MIDI note property', error)
    );
}

function readExpressionValue(node: MidiNote, lane: PianoRollExpressionLaneName): number {
    if (lane === 'velocity') {
        return valueOr(node.velocity, DEFAULT_NOTE_VELOCITY);
    }
    if (lane === 'pressure') {
        return node.pressure ?? 0;
    }
    if (lane === 'slide') {
        return node.slide ?? 0;
    }
    return (((node.pitchBend ?? 0) + PITCH_BEND_CENTER) / HIGH_RESOLUTION_MAX) * MAX_MIDI_DATA_7BIT;
}

function valueOr<Value>(value: Value | undefined, fallback: Value): Value {
    return value ?? fallback;
}

function readExpressionCurve(node: MidiNote, lane: PianoRollExpressionLaneName) {
    if (lane === 'pressure' || lane === 'slide') {
        return node.expression?.[lane];
    }
    return undefined;
}

function writePitchBend(cid: string, nid: string, val: number | undefined): void {
    let pitchBend: number | undefined;
    if (val !== undefined) {
        pitchBend = Math.round((val / MAX_MIDI_DATA_7BIT) * HIGH_RESOLUTION_MAX) - PITCH_BEND_CENTER;
    }
    setNotePitchBend(cid, nid, pitchBend);
}

function expressionWriter(lane: PianoRollExpressionLaneName): NotePropertyWriter {
    if (lane === 'velocity') {
        return { setValue: setNoteVelocity, setValues: setNoteVelocities };
    }
    const hasValue = (node: MidiNote): boolean => node[lane] !== undefined;
    if (lane === 'pressure') {
        return { hasValue, setValue: setNotePressure };
    }
    if (lane === 'slide') {
        return { hasValue, setValue: setNoteSlide };
    }
    return { hasValue, setValue: writePitchBend };
}

const EXPRESSION_LANE_LABELS: Record<PianoRollExpressionLaneName, string> = {
    velocity: 'Velocity',
    pressure: 'Pressure',
    slide: 'Slide',
    pitchBend: 'Pitch Bend',
};

function PianoRollExpressionLane({
    activeExpressionLane,
    clipId,
    notes,
    takeProjections,
    trackId,
    selectedNoteIds,
    openedClipNotes,
    beatWidth,
    contentWidth,
    expressionScrollRef,
}: PianoRollExpressionLaneProps): ReactElement {
    return (
        <Row align="stretch" shrink className="h-28 min-h-[64px] border-t border-border/20 bg-surface-well">
            <Stack
                align="center"
                justify="center"
                shrink={false}
                className="border-r border-border/10 py-1 overflow-hidden"
                style={{ width: PITCH_RAIL_WIDTH }}
            >
                <span
                    className="block whitespace-nowrap text-[8px] leading-none text-muted-foreground uppercase rotate-180"
                    style={{ writingMode: 'vertical-rl' }}
                >
                    {EXPRESSION_LANE_LABELS[activeExpressionLane]}
                </span>
            </Stack>
            <div ref={expressionScrollRef} className="flex-1 overflow-x-auto" style={{ scrollbarWidth: 'none' }}>
                <div style={{ width: contentWidth, height: '100%' }}>
                    <NotePropertyLane
                        clipId={clipId}
                        primaryClipNotes={notes}
                        takeProjections={takeProjections}
                        setFrozenValue={(viewId, value) =>
                            updateFrozenExpressionValue(takeProjections, viewId, value, activeExpressionLane)
                        }
                        trackId={trackId}
                        selectedNoteIds={selectedNoteIds}
                        openedClipNotes={openedClipNotes}
                        beatWidth={beatWidth}
                        scrollRef={expressionScrollRef}
                        getValue={(node) => readExpressionValue(node, activeExpressionLane)}
                        getCurve={(node) => readExpressionCurve(node, activeExpressionLane)}
                        {...expressionWriter(activeExpressionLane)}
                        label={activeExpressionLane}
                        undoLabel={`Change ${activeExpressionLane}`}
                    />
                </div>
            </div>
        </Row>
    );
}

function revealFocusedToolbarControl(event: FocusEvent<HTMLDivElement>): void {
    const focusedControl = event.target;
    if (!(focusedControl instanceof HTMLElement)) {
        return;
    }
    const viewport = event.currentTarget;
    const viewportRect = viewport.getBoundingClientRect();
    const controlRect = focusedControl.getBoundingClientRect();
    if (controlRect.left < viewportRect.left) {
        viewport.scrollLeft += controlRect.left - viewportRect.left;
        return;
    }
    if (controlRect.right > viewportRect.right) {
        viewport.scrollLeft += controlRect.right - viewportRect.right;
    }
}

function PianoRollToolbarRegion({ surface }: { surface: PianoRollViewSurface }): ReactElement {
    const { props, viewport, project, modes, opening } = surface;
    return (
        <div className="min-w-0 overflow-x-auto overflow-y-hidden" onFocusCapture={revealFocusedToolbarControl}>
            <PianoRollToolbar
                gridSnap={viewport.gridSnap}
                onGridSnapChange={viewport.setGridSnap}
                scaleRoot={project.keyRoot}
                onScaleRootChange={setProjectKeyRoot}
                scaleType={project.scaleName}
                onScaleTypeChange={setProjectScaleName}
                isFolded={modes.isFolded}
                onToggleFolded={() => modes.setIsFolded((param) => !param)}
                constrainToScale={modes.constrainToScale}
                onToggleConstrainToScale={() => modes.setConstrainToScale((param: boolean) => !param)}
                stepInput={project.stepRecord.active}
                onToggleStepInput={() => toggleStepRecordingForClip({ clipId: props.clipId })}
                showGhostNotes={modes.showGhostNotes}
                onToggleGhostNotes={() => modes.setShowGhostNotes((param) => !param)}
                chordMode={modes.chordMode}
                onToggleChordMode={() => modes.setChordMode((param) => !param)}
                chordType={modes.chordType}
                onChordTypeChange={modes.setChordType}
                paintMode={modes.paintMode}
                onTogglePaintMode={() => modes.setPaintMode((param) => !param)}
                lassoMode={modes.lassoMode}
                onToggleLassoMode={() => modes.setLassoMode((param) => !param)}
                notePreviewEnabled={modes.notePreviewEnabled}
                onToggleNotePreview={() => modes.setNotePreviewEnabled((param: boolean) => !param)}
                zoom={viewport.zoom}
                onZoomChange={viewport.setZoom}
                rowHeight={viewport.rowHeight}
                onRowHeightChange={opening.changeRowHeight}
                openedClips={props.openedClipIds?.map((id) => ({ id, name: id }))}
                focusedClipId={modes.focusedClipId}
                onFocusedClipIdChange={modes.setFocusedClipId}
                showExpressionView={modes.showExpressionView}
                onToggleExpressionView={() => modes.setShowExpressionView((param) => !param)}
                activeExpressionLane={modes.activeExpressionLane}
                onActiveExpressionLaneChange={modes.setActiveExpressionLane}
                mpeExpressionLanes={surface.projection.mpeExpressionLanes}
            />
        </div>
    );
}

function PianoRollCanvasRegion({ surface }: { surface: PianoRollViewSurface }): ReactElement {
    const { props, refs, viewport, project, projection, models, opening } = surface;
    const { openingScroll } = opening;
    const { expressionScrollRef, scrollRef, canvasRef } = refs;
    return (
        // The canvas's focus line is drawn here: one around the canvas itself is covered on every side.
        <Row
            align="stretch"
            grow
            className={cn(
                'relative min-h-[70px]',
                'after:pointer-events-none after:absolute after:inset-0 after:z-20',
                'has-[canvas:focus-visible]:after:outline-1 has-[canvas:focus-visible]:after:-outline-offset-1',
                'has-[canvas:focus-visible]:after:outline-border-focus'
            )}
        >
            <Row
                align="stretch"
                grow
                className="overflow-auto"
                ref={scrollRef}
                onScroll={(event) => {
                    if (!openingScroll.isOpeningScroll(event.currentTarget)) {
                        openingScroll.settle();
                    }
                    // What lay under a resting pointer has moved on; its next move points again.
                    surface.pointed.set(null);
                    const sl = event.currentTarget.scrollLeft;
                    props.onScrollChange?.(sl);
                    if (expressionScrollRef.current) {
                        expressionScrollRef.current.scrollLeft = sl;
                    }
                }}
            >
                {/* Piano keys sidebar */}
                <PianoRollKeyRail
                    visiblePitches={opening.visiblePitches}
                    rowHeight={viewport.rowHeight}
                    contentHeight={opening.contentHeight}
                    scaleName={project.scaleName}
                    scaleRoot={project.keyRoot}
                    pointed={surface.pointed}
                />

                <PianoRollCanvas
                    canvasRef={canvasRef}
                    rulerRef={refs.rulerRef}
                    contentWidth={projection.contentWidth}
                    contentHeight={opening.contentHeight}
                    cursor={models.hoverCursor}
                    onMouseDown={(event) => {
                        openingScroll.settle();
                        models.handleMouseDown(event);
                    }}
                    onMouseMove={models.handleMouseMove}
                    onMouseUp={models.handleMouseUp}
                    onMouseLeave={models.handleMouseLeave}
                    onPointerCancel={models.cancelLasso}
                    onBlur={models.cancelLasso}
                    onDoubleClick={models.handleDoubleClick}
                    onKeyDown={(event) => {
                        openingScroll.settle();
                        models.handleKeyDown(event);
                    }}
                    onContextMenu={models.handleContextMenu}
                >
                    <PianoRollPlayhead clipId={props.clipId} beatWidth={surface.beatWidth} />
                </PianoRollCanvas>
            </Row>
        </Row>
    );
}

function PianoRollContextMenuRegion({ surface }: { surface: PianoRollViewSurface }): ReactElement | null {
    const { props, projection, models, setSelectedNoteIds } = surface;
    const { ctxMenu } = models;
    if (!ctxMenu) {
        return null;
    }
    const primaryTakeProjection = projection.takeProjections.get(props.clipId);
    const hasFrozenContextSelection = [...props.selectedNoteIds].some((id) =>
        primaryTakeProjection?.ownersByViewId.has(id)
    );
    const contextUsesFrozenRows = Boolean(
        primaryTakeProjection &&
        (hasFrozenContextSelection ||
            (props.selectedNoteIds.size === 0 && primaryTakeProjection.insertOwnerAtBeat(ctxMenu.beat) !== null))
    );
    let contextSelectedNoteIds = props.selectedNoteIds;
    if (!contextUsesFrozenRows) {
        contextSelectedNoteIds = new Set(
            Array.from(props.selectedNoteIds, (id) => primaryTakeProjection?.baseOwnersByViewId.get(id)?.row.id ?? id)
        );
    }
    const notes = contextUsesFrozenRows ? projection.notes : projection.baseNotes;
    return (
        <PianoRollContextMenu
            menu={ctxMenu}
            clipId={props.clipId}
            notes={notes}
            takeProjection={projection.takeProjections.get(props.clipId)}
            selectedNoteIds={contextSelectedNoteIds}
            onClose={() => models.setCtxMenu(null)}
            onSelectAll={() => setSelectedNoteIds(new Set(projection.notes.map((node) => node.id)))}
            onClearSelection={() => setSelectedNoteIds(new Set())}
        />
    );
}

export function PianoRollView({ surface }: { surface: PianoRollViewSurface }): ReactElement {
    const { props, refs, projection, modes, setSelectedNoteIds } = surface;
    const { canvasRef, expressionScrollRef } = refs;
    return (
        <PianoRollNoteNavigator
            clipId={props.clipId}
            notes={projection.notes}
            openedClipNotes={projection.openedClipNotes}
            clips={projection.editedClips}
            selectedNoteIds={props.selectedNoteIds}
            setSelectedNoteIds={setSelectedNoteIds}
            canvasRef={canvasRef}
            toolbar={<PianoRollToolbarRegion surface={surface} />}
            contextMenu={<PianoRollContextMenuRegion surface={surface} />}
        >
            <>
                <PianoRollCanvasRegion surface={surface} />
                {/* I4: Expression View bottom panel */}
                {modes.showExpressionView ? (
                    <PianoRollExpressionLane
                        activeExpressionLane={modes.activeExpressionLane}
                        clipId={props.clipId}
                        notes={projection.notes}
                        takeProjections={projection.takeProjections}
                        trackId={props.trackId}
                        selectedNoteIds={props.selectedNoteIds}
                        openedClipNotes={projection.openedClipNotes}
                        beatWidth={surface.beatWidth}
                        contentWidth={projection.contentWidth}
                        expressionScrollRef={expressionScrollRef}
                    />
                ) : null}
            </>
        </PianoRollNoteNavigator>
    );
}
