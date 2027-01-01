import { type KeyboardEvent, type RefObject, useId, useLayoutEffect, useState } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { isPlainEscapePress } from '#/utils/UI/activeDragGesture';

import { type FermenterPatch } from '../../models/FermenterPatch';
import { FERMENTER_PRESETS } from '../../useCases/fermenterQueries/helpers';
import { type FermenterSection } from '../components/SectionNav';
import { useDeviceWindowBands } from '../hooks/useDeviceWindowBands';
import { useFermenterMacroGesture } from '../hooks/useFermenterMacroGesture';
import { usePresetFilter } from '../hooks/usePresetFilter';
import { useSignalFlowJump } from '../hooks/useSignalFlowJump';

import { useFermenterPatchSession } from './useFermenterPatchSession';
import { useFermenterUserPatches } from './useFermenterUserPatches';

type FermenterUserPatches = ReturnType<typeof useFermenterUserPatches>['userPatches'];

function usePresetBenchReveal(
    presetsOpen: boolean,
    presetsRef: RefObject<HTMLElement | null>,
    editorRef: RefObject<HTMLElement | null>
): void {
    useLayoutEffect(() => {
        const bench = presetsRef.current;
        const editor = editorRef.current;
        if (!presetsOpen || !bench || !editor) {
            return;
        }
        bench.focus({ preventScroll: true });
        // From the top, `nearest` leaves the tab row and right part in place when the bench fits, and
        // aligns the bench's start, with its search field, when it is taller than the editor.
        editor.scrollTop = 0;
        bench.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }, [presetsOpen, presetsRef, editorRef]);
}

function usePresetBench(
    presetsRef: RefObject<HTMLElement | null>,
    editorRef: RefObject<HTMLElement | null>,
    presetsKeyRef: RefObject<HTMLButtonElement | null>
) {
    const [leftView, setLeftView] = useState<'section' | 'presets'>('section');
    const presetsOpen = leftView === 'presets';
    usePresetBenchReveal(presetsOpen, presetsRef, editorRef);

    function closePresets(): void {
        setLeftView('section');
        presetsKeyRef.current?.focus();
    }

    function togglePresets(): void {
        if (presetsOpen) {
            closePresets();
            return;
        }
        setLeftView('presets');
    }

    /** The whole panel's: while the list is open, an Escape that nothing inside has claimed closes it. */
    function handlePresetsKeyDown(event: KeyboardEvent<HTMLElement>): void {
        // Safari ends a composition before the key press that cancelled it, so 229 marks that press.
        const composing = event.nativeEvent.isComposing || event.keyCode === 229;
        const unclaimed = !event.defaultPrevented && !composing;
        if (!presetsOpen || !unclaimed || !isPlainEscapePress(event.nativeEvent)) {
            return;
        }
        // The floating device window closes on any Escape that nothing inside it has claimed.
        event.preventDefault();
        event.stopPropagation();
        closePresets();
    }

    return { presetsOpen, setLeftView, closePresets, togglePresets, handlePresetsKeyDown };
}

type FermenterPanelViewInput = {
    deviceId: string;
    patch: FermenterPatch;
    patchOwner: string | null;
    remountKey: string;
    userPatches: FermenterUserPatches;
    currentPresetId: string | null;
    onStepPreset: (presetId: string) => void;
};

function useFermenterPanelView(
    { deviceId, patch, patchOwner, remountKey, userPatches, currentPresetId, onStepPreset }: FermenterPanelViewInput,
    presetsRef: RefObject<HTMLElement | null>,
    editorRef: RefObject<HTMLElement | null>,
    presetsKeyRef: RefObject<HTMLButtonElement | null>
) {
    const [section, setSection] = useState<FermenterSection>('osc');
    const [chosenMacro, setChosenMacro] = useState(0);
    const sectionId = useId();
    const sectionTabIdPrefix = `fermenter-${sectionId}-section`;
    const sectionPanelId = `fermenter-${sectionId}-panel`;
    const flow = useSignalFlowJump(remountKey, setSection, sectionTabIdPrefix, sectionPanelId);
    const presetsId = useId();
    const bands = useDeviceWindowBands();
    const macroGesture = useFermenterMacroGesture({ deviceId, patchOwner, patch });

    const { presetsOpen, setLeftView, closePresets, togglePresets, handlePresetsKeyDown } = usePresetBench(
        presetsRef,
        editorRef,
        presetsKeyRef
    );

    function showSection(next: FermenterSection): void {
        flow.forgetEffect();
        setSection(next);
        setLeftView('section');
    }

    function showEditor(): void {
        flow.forgetEffect();
        setLeftView('section');
        const tab = document.getElementById(getDawTabId(sectionTabIdPrefix, section));
        if (!tab) {
            return;
        }
        tab.focus({ preventScroll: true });
        tab.scrollIntoView({ block: 'start', inline: 'nearest' });
    }

    const presetList = usePresetFilter({
        presets: FERMENTER_PRESETS,
        userPatches,
        currentPresetId,
        onStepPreset,
    });

    return {
        section,
        chosenMacro,
        setChosenMacro,
        sectionTabIdPrefix,
        sectionPanelId,
        flow,
        presetsId,
        presetsOpen,
        // Every tab fills the editor's height, so each box down to it hands the height on.
        tabFillsHeight: !presetsOpen,
        bands,
        macroGesture,
        closePresets,
        togglePresets,
        handlePresetsKeyDown,
        showSection,
        showEditor,
        presetList,
    };
}

export function useFermenterPanel(
    deviceId: string,
    presetsRef: RefObject<HTMLElement | null>,
    editorRef: RefObject<HTMLElement | null>,
    presetsKeyRef: RefObject<HTMLButtonElement | null>
) {
    const patches = useFermenterUserPatches();
    const session = useFermenterPatchSession(deviceId, patches.userPatches);
    const view = useFermenterPanelView(
        {
            deviceId,
            patch: session.patch,
            patchOwner: session.patchOwner,
            remountKey: session.remountKey,
            userPatches: patches.userPatches,
            currentPresetId: session.currentPresetId,
            onStepPreset: session.loadPreset,
        },
        presetsRef,
        editorRef,
        presetsKeyRef
    );

    function savePreset(name: string): boolean {
        return patches.savePatch(name, session.patch);
    }

    return { deviceId, ...patches, ...session, ...view, savePreset };
}

export type FermenterPanelModel = ReturnType<typeof useFermenterPanel>;
