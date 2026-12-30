import { type ReactElement, type RefObject, useEffect, useId, useRef, useState } from 'react';

import { DawTabStrip, getDawTabId } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { cn } from '#/utils/Styles/cn';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { glutenBlendStage } from '../../models/GlutenTopologyGating';
import { glutenStore, getGlutenState, type GlutenState } from '../../stores/glutenStore';
import { hydrateGlutenPatchFromProject } from '../../useCases/glutenParamBridge/hydrateGlutenPatchFromProject';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { hydrateGlutenDisclosureFromProject } from '../../useCases/hydrateGlutenDisclosureFromProject';
import { stepGlutenFactoryPreset } from '../../useCases/stepGlutenFactoryPreset';
import { GlutenLevelHistory } from '../components/GlutenLevelHistory';
import { GlutenReductionMeter } from '../components/GlutenMeterReadouts';

import { GlutenAdvancedStrip } from './GlutenAdvancedStrip';
import { GlutenCurveColumn } from './GlutenCurveColumn';
import { GlutenDetectorStrip } from './GlutenDetectorStrip';
import { GlutenKnobRow } from './GlutenKnobRow';
import { GlutenPresetMenu } from './GlutenPresetMenu';
import { GlutenReadoutStrip } from './GlutenReadoutStrip';
import { GlutenRoutingStrip } from './GlutenRoutingStrip';
import { GlutenSidechainStrip } from './GlutenSidechainStrip';
import { GlutenTypeRow } from './GlutenTypeRow';

const SECTIONS = ['Dynamics', 'Detector', 'Sidechain', 'Routing', 'Advanced'] as const;
type GlutenSection = (typeof SECTIONS)[number];

/**
 * Brings the chosen section back into the workspace's view. Dynamics keeps the overview above it in view too,
 * unless a second stage needs keeping in view.
 */
function revealSection(
    workspace: HTMLElement | null,
    task: HTMLElement | null,
    section: GlutenSection,
    keepStageInView = false
): void {
    if (!workspace) {
        return;
    }
    if (section === 'Dynamics' && !keepStageInView) {
        workspace.scrollTop = 0;
        return;
    }
    if (!task) {
        return;
    }
    const viewport = workspace.getBoundingClientRect();
    const sectionTop = task.getBoundingClientRect().top;
    // The workspace sets this scroll padding only while the readings stick over its foot, as far as they reach.
    const covered = Number.parseFloat(getComputedStyle(workspace).getPropertyValue('scroll-padding-bottom'));
    // It also sets top padding while the second-stage row is pinned at the top of a narrow workspace.
    const topInset = Number.parseFloat(getComputedStyle(workspace).getPropertyValue('scroll-padding-top'));
    const targetTop = viewport.top + (Number.isNaN(topInset) ? 0 : topInset);
    if (sectionTop < targetTop || sectionTop > viewport.bottom - (Number.isNaN(covered) ? 0 : covered) - 48) {
        workspace.scrollTop += sectionTop - targetTop;
    }
}

const defaultGlutenInstances: Record<string, GlutenState> = {};
const defaultTrackState = { tracks: [], selectedTrackId: null, ghostClips: [] };

function GlutenHeader({
    deviceId,
    patch,
    section,
    tabsId,
    panelId,
    onSelectSection,
}: {
    deviceId: string;
    patch: GlutenPatch;
    section: GlutenSection;
    tabsId: string;
    panelId: string;
    onSelectSection: (next: GlutenSection) => void;
}): ReactElement {
    return (
        <DevicePanelHeaderSlots
            preset={
                <>
                    {/* The slot takes no label of its own, so the group around its name and step keys does. */}
                    <div role="group" aria-label="Preset" className="flex">
                        <DevicePresetSlot
                            name={patch.name}
                            previousLabel="Previous preset"
                            nextLabel="Next preset"
                            onPrevious={() => {
                                void stepGlutenFactoryPreset(deviceId, -1);
                            }}
                            onNext={() => {
                                void stepGlutenFactoryPreset(deviceId, 1);
                            }}
                        />
                    </div>
                    <GlutenPresetMenu deviceId={deviceId} presetName={patch.name} />
                </>
            }
            actions={
                <>
                    <Button
                        type="button"
                        size="panel"
                        aria-pressed={patch.deltaListen}
                        onClick={() => {
                            setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.deltaListen, !patch.deltaListen);
                        }}
                    >
                        Delta
                    </Button>
                    <Button
                        type="button"
                        size="panel"
                        aria-pressed={patch.gainMatchBypass}
                        onClick={() => {
                            setGlutenParamWithAudio(
                                deviceId,
                                GLUTEN_PARAM_IDS.gainMatchBypass,
                                !patch.gainMatchBypass
                            );
                        }}
                    >
                        Match
                    </Button>
                </>
            }
            tabs={
                <DawTabStrip
                    size="panel"
                    label="Gluten editor sections"
                    idPrefix={tabsId}
                    items={SECTIONS.map((name) => ({ id: name, label: name }))}
                    activeId={section}
                    onChange={onSelectSection}
                    panelId={panelId}
                />
            }
        />
    );
}

function GlutenSectionContent({
    deviceId,
    patch,
    section,
}: {
    deviceId: string;
    patch: GlutenPatch;
    section: GlutenSection;
}): ReactElement | null {
    switch (section) {
        case 'Dynamics':
            return null;
        case 'Detector':
            return <GlutenDetectorStrip deviceId={deviceId} patch={patch} />;
        case 'Sidechain':
            return <GlutenSidechainStrip deviceId={deviceId} patch={patch} />;
        case 'Routing':
            return <GlutenRoutingStrip deviceId={deviceId} patch={patch} />;
        case 'Advanced':
            return <GlutenAdvancedStrip deviceId={deviceId} patch={patch} />;
        default: {
            const unhandledSection: never = section;
            throw new Error(`Unknown Gluten section: ${String(unhandledSection)}`);
        }
    }
}

function GlutenTabPanel({
    deviceId,
    patch,
    section,
    tabPanelRef,
    tabsId,
    panelId,
}: {
    deviceId: string;
    patch: GlutenPatch;
    section: GlutenSection;
    tabPanelRef: RefObject<HTMLDivElement | null>;
    tabsId: string;
    panelId: string;
}): ReactElement {
    return (
        <div
            ref={tabPanelRef}
            id={panelId}
            role="tabpanel"
            aria-labelledby={getDawTabId(tabsId, section)}
            className="-mt-3 flex flex-col gap-3.5 pt-3"
        >
            {/* Beside the curve the history gives up what a tab's controls take. */}
            <div className="flex flex-col gap-3.5 @[46rem]/panel:min-h-[222px]">
                <GlutenSectionContent deviceId={deviceId} patch={patch} section={section} />
                <div className="flex h-[222px] flex-col @[46rem]/panel:h-auto @[46rem]/panel:min-h-[108px] @[46rem]/panel:flex-1">
                    <GlutenLevelHistory deviceId={deviceId} />
                </div>
            </div>
            <GlutenKnobRow deviceId={deviceId} patch={patch} />
        </div>
    );
}

function GlutenWorkspace({
    deviceId,
    patch,
    section,
    secondStageRunning,
    savedParameterValues,
    workspaceRef,
    tabPanelRef,
    tabsId,
    panelId,
}: {
    deviceId: string;
    patch: GlutenPatch;
    section: GlutenSection;
    secondStageRunning: boolean;
    savedParameterValues: Readonly<Record<string, number>> | undefined;
    workspaceRef: RefObject<HTMLElement | null>;
    tabPanelRef: RefObject<HTMLDivElement | null>;
    tabsId: string;
    panelId: string;
}): ReactElement {
    return (
        <>
            <Stack
                as="section"
                ref={workspaceRef}
                aria-label="Gluten workspace"
                tabIndex={0}
                // While the readings stick to the bottom edge, the scroll padding keeps a focused control above them.
                className={cn(
                    'min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain outline-none [--readout-strip-height:94px] @[24rem]:[--readout-strip-height:66px] @[43rem]:[--readout-strip-height:42px] [@container_device-window_(height>=400px)]:scroll-pb-(--readout-strip-height)',
                    secondStageRunning && 'scroll-pt-8'
                )}
            >
                {/* Directly inside the scroller, where the shared class can measure the room left of its edge. */}
                <Stack gap={3} shrink={false} className="device-window-content pt-3.5 pb-[11px]">
                    <section
                        aria-label="Gluten dynamics overview"
                        className="flex shrink-0 flex-col gap-[18px] @[46rem]:flex-row @[46rem]:items-start"
                    >
                        <GlutenCurveColumn deviceId={deviceId} patch={patch} />
                        <div className="@container flex min-w-0 flex-col gap-3.5 @[46rem]:flex-1">
                            {/* The meter stands beside the types from a 510px column, and across it below that. */}
                            <div className="contents @[510px]:flex @[510px]:flex-row @[510px]:items-start @[510px]:gap-3.5">
                                <div className="contents @[510px]:block @[510px]:min-w-0 @[510px]:flex-1">
                                    <GlutenTypeRow
                                        deviceId={deviceId}
                                        patch={patch}
                                        savedParameterValues={savedParameterValues}
                                    />
                                </div>
                                <div className="@[510px]:w-56 @[510px]:shrink-0">
                                    <GlutenReductionMeter
                                        deviceId={deviceId}
                                        label={`${patch.name} gain reduction meter`}
                                    />
                                </div>
                            </div>
                            {/*
                                One panel for every tab: what a tab chooses stands here, under the types. Its box
                                starts 12px above what it shows, so a scroll to it leaves that much free.
                            */}
                            <GlutenTabPanel
                                deviceId={deviceId}
                                patch={patch}
                                section={section}
                                tabPanelRef={tabPanelRef}
                                tabsId={tabsId}
                                panelId={panelId}
                            />
                        </div>
                    </section>
                </Stack>
                <GlutenReadoutStrip deviceId={deviceId} />
            </Stack>
        </>
    );
}

export const GlutenPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const allInstances = useStore(glutenStore, defaultGlutenInstances);
    const trackState = useStore(trackStore, defaultTrackState);
    const hasSessionState = allInstances[deviceId] !== undefined;
    const state: GlutenState = allInstances[deviceId] ?? getGlutenState(deviceId);
    const [section, setSection] = useState<GlutenSection>('Dynamics');
    const tabsId = useId();
    const panelId = useId();
    const workspaceRef = useRef<HTMLElement>(null);
    const tabPanelRef = useRef<HTMLDivElement>(null);

    const projectDevice = trackState.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId);
    const projectParameterValues = projectDevice?.parameterValues;
    const projectDeviceState = projectDevice?.deviceState;

    useEffect(() => {
        hydrateGlutenPatchFromProject(deviceId);
    }, [deviceId, projectParameterValues, projectDeviceState]);

    // A project restore can clear the session instance without changing absent metadata.
    useEffect(() => {
        hydrateGlutenDisclosureFromProject(deviceId);
    }, [deviceId, projectDeviceState, hasSessionState]);

    const { patch } = state;
    const secondStageRunning = glutenBlendStage(patch) !== null;

    // Revealed after the chosen section has rendered, so its place in the workspace is the new one.
    useEffect(() => {
        revealSection(workspaceRef.current, tabPanelRef.current, section);
    }, [section]);

    function selectSection(next: GlutenSection): void {
        if (next === section) {
            revealSection(workspaceRef.current, tabPanelRef.current, section, secondStageRunning);
        }
        setSection(next);
    }

    return (
        // The root draws the workspace's focus outline, because the readings are painted over the workspace's own.
        <div className="@container/panel relative flex h-full min-h-0 min-w-0 flex-col has-[>section:focus-visible]:after:pointer-events-none has-[>section:focus-visible]:after:absolute has-[>section:focus-visible]:after:inset-0 has-[>section:focus-visible]:after:z-20 has-[>section:focus-visible]:after:outline-1 has-[>section:focus-visible]:after:-outline-offset-1 has-[>section:focus-visible]:after:outline-ring has-[>section:focus-visible]:after:outline-solid">
            <GlutenHeader
                deviceId={deviceId}
                patch={patch}
                section={section}
                tabsId={tabsId}
                panelId={panelId}
                onSelectSection={selectSection}
            />
            <GlutenWorkspace
                deviceId={deviceId}
                patch={patch}
                section={section}
                secondStageRunning={secondStageRunning}
                savedParameterValues={projectParameterValues}
                workspaceRef={workspaceRef}
                tabPanelRef={tabPanelRef}
                tabsId={tabsId}
                panelId={panelId}
            />
        </div>
    );
};
