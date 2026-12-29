import { type ReactElement, useEffect, useRef, useState } from 'react';

import { Cpu, RotateCcw, Save, Shuffle } from 'lucide-react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';

import { FERMENTER_PRESETS } from '../../useCases/fermenterQueries/helpers';
import { MacroMatrixEditor } from '../components/MacroMatrixEditor';
import { MacroStrip } from '../components/MacroStrip';
import { Oscilloscope } from '../components/Oscilloscope';
import { OutputMeter } from '../components/OutputMeter';
import { PresetBrowser } from '../components/PresetBrowser';
import { XYPad } from '../components/XYPad';
import { useFermenterActiveVoiceCount } from '../hooks/useFermenterTelemetry';

import { FermenterSectionContent } from './FermenterEditorSections';
import { TransformPad } from './TransformPad';

import type { FermenterPanelModel } from './useFermenterPanel';

function FermenterPatchActions({ panel }: { panel: FermenterPanelModel }): ReactElement {
    const [showSave, setShowSave] = useState(false);
    const [saveName, setSaveName] = useState('');
    const { patch } = panel;

    function handleSave(): void {
        if (!saveName.trim()) {
            return;
        }

        if (!panel.savePatch(saveName.trim(), patch)) {
            return;
        }
        setSaveName('');
        setShowSave(false);
    }

    return (
        <Row align="center" gap={0.5} shrink={false}>
            {showSave ? (
                <>
                    <Input
                        type="text"
                        value={saveName}
                        onChange={(event) => setSaveName(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                                handleSave();
                            }
                            if (event.key === 'Escape') {
                                setShowSave(false);
                            }
                        }}
                        placeholder="Name…"
                        className="fermenter-window h-6 w-24 min-w-0 px-2 text-[11px] outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
                        autoFocus
                    />
                    <Button variant="ghost" size="icon-sm" onClick={handleSave} aria-label="Save preset">
                        <Save className="size-3" />
                    </Button>
                </>
            ) : (
                <>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => {
                            setSaveName(patch.name === 'Init' ? '' : patch.name);
                            setShowSave(true);
                        }}
                        aria-label="Open save preset dialog"
                    >
                        <Save className="size-3" />
                    </Button>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={panel.initPatch}
                        aria-label="Reset patch to default"
                    >
                        <RotateCcw className="size-3" />
                    </Button>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={panel.applyRandomPatch}
                        aria-label="Randomize patch"
                    >
                        <Shuffle className="size-3" />
                    </Button>
                </>
            )}
        </Row>
    );
}

export function FermenterPatchHeader({ panel }: { panel: FermenterPanelModel }): ReactElement {
    return (
        <Row
            role="group"
            aria-label="Current patch"
            align="center"
            wrap
            gap={1}
            shrink={false}
            className="border-b border-border/30 bg-surface-inset px-2 py-1"
        >
            <div className="min-w-12 flex-1">
                <div className="truncate text-xs font-semibold text-foreground" title={panel.patch.name}>
                    {panel.patch.name}
                </div>
                {panel.modified ? (
                    <div className="text-[length:var(--text-nano)] text-[var(--color-accent-peach)]">Modified</div>
                ) : null}
            </div>
            <FermenterPatchActions panel={panel} />
            <Row role="group" aria-label="Compare patches" align="center" gap={0.5} shrink={false}>
                {(['a', 'b'] as const).map((slot) => (
                    <Button
                        key={slot}
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`Show patch ${slot.toUpperCase()}`}
                        aria-pressed={panel.auditionSession?.active === slot}
                        disabled={!panel.auditionSession}
                        className="h-6 min-w-6 px-1 text-xs aria-pressed:bg-surface-raised aria-pressed:text-foreground"
                        onClick={() => panel.showAuditionSlot(slot)}
                    >
                        {slot.toUpperCase()}
                    </Button>
                ))}
            </Row>
            <Button
                type="button"
                variant="default"
                size="xs"
                aria-controls={panel.presetsId}
                onClick={() => {
                    const bench = panel.presetsRef.current;
                    if (!bench) {
                        return;
                    }
                    // Align search at the top when the bench is taller than the editor.
                    bench.focus({ preventScroll: true });
                    bench.scrollIntoView({ block: 'start', inline: 'nearest' });
                }}
            >
                Presets
            </Button>
            <Button
                type="button"
                variant="default"
                size="xs"
                aria-controls={panel.sectionPanelId}
                onClick={() => {
                    const tab = document.getElementById(getDawTabId(panel.sectionTabIdPrefix, panel.section));
                    if (!tab) {
                        return;
                    }
                    tab.focus({ preventScroll: true });
                    tab.scrollIntoView({ block: 'start', inline: 'nearest' });
                }}
            >
                Editor
            </Button>
        </Row>
    );
}

function ActiveVoiceCount({ deviceId }: { deviceId: string }) {
    const count = useFermenterActiveVoiceCount(deviceId);
    return <span>{count === undefined ? 'Voices unavailable' : `${count} ${count === 1 ? 'voice' : 'voices'}`}</span>;
}

function ResponsiveOutputTrace({ deviceId }: { deviceId: string }): ReactElement {
    const containerRef = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(360);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) {
            return undefined;
        }
        const observer = new ResizeObserver(([entry]) => {
            const measuredWidth = Math.floor(entry?.contentRect.width ?? 0);
            if (measuredWidth > 0) {
                setWidth(Math.min(measuredWidth, 1200));
            }
        });
        observer.observe(container);
        return () => observer.disconnect();
    }, []);

    return (
        <div ref={containerRef} className="min-w-0 [&>canvas]:max-w-full">
            <Oscilloscope deviceId={deviceId} width={width} height={96} />
        </div>
    );
}

function FermenterOutputSection({ deviceId }: { deviceId: string }): ReactElement {
    return (
        <Stack gap={1} className="border-t border-border/20 pt-2">
            <Row align="center" justify="between" wrap gap={1}>
                <h3 className="text-xs font-semibold text-foreground">Output</h3>
                <Row align="center" gap={2} className="text-[10px] text-muted-foreground">
                    <Cpu aria-hidden="true" className="size-3" />
                    <ActiveVoiceCount deviceId={deviceId} />
                    <OutputMeter deviceId={deviceId} height={18} />
                </Row>
            </Row>
            <ResponsiveOutputTrace deviceId={deviceId} />
        </Stack>
    );
}

export function FermenterPresetBench({ panel }: { panel: FermenterPanelModel }): ReactElement {
    const { presetsId, presetsRef, currentPresetId, userPatches, loadPreset } = panel;

    return (
        <aside
            id={presetsId}
            ref={presetsRef}
            aria-label="Preset bench"
            tabIndex={-1}
            className="fermenter-window min-w-0 scroll-my-2 p-2"
        >
            <h3 className="px-1 text-xs font-semibold text-foreground">Preset bench</h3>
            <PresetBrowser
                currentPresetId={currentPresetId}
                userPatches={userPatches}
                presets={FERMENTER_PRESETS}
                onLoadPreset={loadPreset}
                onStepPreset={loadPreset}
            />
        </aside>
    );
}

export function FermenterMacroRig({ panel }: { panel: FermenterPanelModel }): ReactElement {
    return (
        <Stack as="aside" aria-label="Macro rig" gap={2} className="fermenter-window min-w-0 p-2">
            <h3 className="px-1 text-xs font-semibold text-foreground">Macro rig</h3>
            <Stack gap={2}>
                <Row justify="center">
                    <XYPad
                        xValue={panel.patch.macros[0]}
                        yValue={panel.patch.macros[1]}
                        xLabel="Bright"
                        yLabel="Motion"
                        onChange={panel.setMacroPad}
                        size={152}
                    />
                </Row>
                <MacroStrip compact values={panel.patch.macros} onChange={panel.setMacro} revealKey={panel.modified} />
                <MacroMatrixEditor mappings={panel.patch.macroMappings} onChange={panel.setMacroMappings} />
            </Stack>
        </Stack>
    );
}

export function FermenterInspector({ panel }: { panel: FermenterPanelModel }): ReactElement {
    const { section, deviceId, patch } = panel;

    return (
        <Stack
            as="section"
            aria-label="Fermenter inspector"
            gap={2}
            className="fermenter-window @container/inspector min-w-0 p-2 @min-[42rem]/editor:col-span-2 @min-[68rem]/editor:col-span-1"
        >
            <div
                role="tabpanel"
                id={panel.sectionPanelId}
                aria-labelledby={getDawTabId(panel.sectionTabIdPrefix, section)}
                tabIndex={0}
            >
                <FermenterSectionContent
                    section={section}
                    deviceId={deviceId}
                    patch={patch}
                    onParam={panel.onParam}
                    onSelectFlowSection={(nextSection) => {
                        panel.setSection(nextSection);
                        document.getElementById(getDawTabId(panel.sectionTabIdPrefix, nextSection))?.focus();
                    }}
                />
                <div hidden={section !== 'scene'}>
                    <TransformPad key={deviceId} deviceId={deviceId} />
                </div>
            </div>

            <FermenterOutputSection deviceId={deviceId} />
        </Stack>
    );
}
