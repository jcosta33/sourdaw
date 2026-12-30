import { useEffect, useId, useRef, useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';

import { type GlutenPatch, type GlutenStyle, type GlutenTopology } from '../../models/GlutenPatch';
import {
    glutenCardNotice,
    glutenControlGate,
    glutenStageTwoOptionGate,
    type GlutenControlGate,
} from '../../models/GlutenTopologyGating';
import { glutenStore, getGlutenState, type GlutenState } from '../../stores/glutenStore';
import { hydrateGlutenPatchFromProject } from '../../useCases/glutenParamBridge/hydrateGlutenPatchFromProject';
import { loadGlutenPatchWithAudio } from '../../useCases/glutenParamBridge/loadGlutenPatchWithAudio';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { hydrateGlutenDisclosureFromProject } from '../../useCases/hydrateGlutenDisclosureFromProject';
import { selectGlutenFactoryPreset } from '../../useCases/selectGlutenFactoryPreset';
import { useGlutenMeters } from '../hooks/useGlutenMeters';

import { buildStylePatch, formatPhaseCorr, glutenPanelDerived, type GlutenSection } from './glutenPanelModel';

const defaultGlutenInstances: Record<string, GlutenState> = {};
const defaultTrackState = { tracks: [], selectedTrackId: null, ghostClips: [] };

function useGlutenPanelSource(deviceId: string) {
    const allInstances = useStore(glutenStore, defaultGlutenInstances);
    const trackState = useStore(trackStore, defaultTrackState);
    const hasSessionState = allInstances[deviceId] !== undefined;
    const state: GlutenState = allInstances[deviceId] ?? getGlutenState(deviceId);
    // Meters live in their own per-device store: a ~60 Hz tick on this device
    // re-renders this panel's meter readouts without rebuilding the patch map,
    // and a tick on another open panel leaves this one untouched.
    const meters = useGlutenMeters(deviceId);

    const projectDevice = trackState.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId);
    const projectParameterValues = projectDevice?.parameterValues;
    const projectDeviceState = projectDevice?.deviceState;
    const previousProjectValuesRef = useRef<{
        deviceId: string;
        values: Readonly<Record<string, number>>;
    } | null>(null);

    useEffect(() => {
        const previous = previousProjectValuesRef.current;
        hydrateGlutenPatchFromProject(
            deviceId,
            undefined,
            previous?.deviceId === deviceId ? previous.values : undefined
        );
        previousProjectValuesRef.current = projectParameterValues ? { deviceId, values: projectParameterValues } : null;
    }, [deviceId, projectParameterValues, projectDeviceState]);

    // A project restore can clear the session instance without changing absent metadata.
    useEffect(() => {
        hydrateGlutenDisclosureFromProject(deviceId);
    }, [deviceId, projectDeviceState, hasSessionState]);

    return { state, meters };
}

function useGlutenPanelNavigation() {
    const [section, setSection] = useState<GlutenSection>('Dynamics');
    const sectionId = useId();
    const workspaceRef = useRef<HTMLElement>(null);
    const sectionRef = useRef<HTMLElement>(null);

    function selectSection(next: GlutenSection): void {
        setSection(next);
        const workspace = workspaceRef.current;
        const task = sectionRef.current;
        if (!workspace || !task) {
            return;
        }

        if (next === 'Dynamics') {
            workspace.scrollTop = 0;
            return;
        }

        const viewport = workspace.getBoundingClientRect();
        const sectionTop = task.getBoundingClientRect().top;
        if (sectionTop < viewport.top || sectionTop > viewport.bottom - 48) {
            workspace.scrollTop += sectionTop - viewport.top;
        }
    }

    return { section, sectionId, workspaceRef, sectionRef, selectSection };
}

function createGlutenPanelActions(deviceId: string, patch: GlutenPatch) {
    function setParam<Key extends keyof GlutenPatch>(
        paramKey: Key,
        value: GlutenPatch[Key],
        isTransient?: boolean
    ): void {
        if (isTransient === undefined) {
            setGlutenParamWithAudio(deviceId, paramKey, value);
            return;
        }
        setGlutenParamWithAudio(deviceId, paramKey, value, isTransient);
    }

    function applyStyle(style: GlutenStyle): void {
        loadGlutenPatchWithAudio(deviceId, buildStylePatch(style, patch));
    }

    function selectPreset(presetId: string): void {
        void selectGlutenFactoryPreset(deviceId, presetId);
    }

    /**
     * Whether anything now processing audio can hear this parameter.
     *
     * Every gated control on the panel asks, and the answer comes from
     * `GLUTEN_TOPOLOGY_GAPS` — one table, measured against the crate by
     * `crates/daw-dsp/tests/gluten_topology_param_reach.rs` and welded to the
     * Rust `set_param` arms by `glutenTopologyGating.spec.ts`. Nothing here
     * enumerates which controls are dead: the day a gap is closed in Rust its
     * row is deleted (the weld reds until it is) and the control comes back
     * with no edit to this file.
     */
    function gateFor(paramKey: keyof GlutenPatch, controlLabel: string): GlutenControlGate {
        return glutenControlGate({ patch, paramKey, controlLabel });
    }

    /**
     * One visible line per card, naming that card's refused controls and how to
     * get them back.
     *
     * `title` is the only channel a disabled control had, and it has no
     * keyboard trigger and no touch trigger — so a sighted keyboard user could
     * not read an explanation a screen-reader user hears in full. The gates are
     * resolved twice, here and at the control, which is free: resolution is a
     * pure table lookup.
     */
    function cardNotice(entries: readonly (readonly [keyof GlutenPatch, string])[]): string | null {
        return glutenCardNotice({
            labels: entries.map(([, label]) => label),
            gates: entries.map(([paramKey, label]) => gateFor(paramKey, label)),
        });
    }

    function stageTwoGate(option: GlutenTopology): GlutenControlGate {
        return glutenStageTwoOptionGate({ patch, option });
    }

    return { setParam, applyStyle, selectPreset, gateFor, cardNotice, stageTwoGate };
}

export function useGlutenPanel(deviceId: string) {
    const source = useGlutenPanelSource(deviceId);
    const navigation = useGlutenPanelNavigation();
    const patch = source.state.patch;
    const derived = glutenPanelDerived(patch);
    const actions = createGlutenPanelActions(deviceId, patch);
    const { grDb, inputDb, outputDb, crest, phaseCorr, latency } = source.meters;

    return {
        deviceId,
        patch,
        ...navigation,
        ...derived,
        ...actions,
        grDb,
        inputDb,
        outputDb,
        crest,
        latency,
        phaseCorrStr: formatPhaseCorr(phaseCorr),
    };
}

export type GlutenPanelModel = ReturnType<typeof useGlutenPanel>;
