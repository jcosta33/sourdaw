import {
    type Dispatch,
    type DragEvent,
    type RefObject,
    type SetStateAction,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { modulationDragPreviewStore, modulationStore } from '#/modules/Automation/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';

import { type DeviceParameterView as DeviceParameter } from '../../../../models/PluginDescriptorViewTypes';
import { type Device } from '../../../../models/TrackViewTypes';

import { isDiscreteParameter } from './deviceParameterValueModel';
import { type ParameterHalo } from './useDeviceParameterModulation';

type EnteredModulationTarget = {
    modulatorId: string;
    trackId: string;
    deviceId: string;
    paramId: string;
    isCurrentProject: () => boolean;
    sourceProjectAuthority: { isCurrent: () => boolean };
};

export type DeviceDropTarget = {
    displayedModulations: ParameterHalo[];
    handleDragEnter: (event: DragEvent<HTMLDivElement>) => void;
    handleDragOver: (event: DragEvent<HTMLDivElement>) => void;
    handleDragLeave: (event: DragEvent<HTMLDivElement>) => void;
    handleDrop: (event: DragEvent<HTMLDivElement>) => void;
};

type DeviceParameterDropTargetOptions = {
    param: DeviceParameter;
    device: Device;
    trackId: string;
    sourceColors: Map<string, string>;
    modulations: ParameterHalo[];
    draggedModulatorId: string | null;
    draggedSourceAuthority: { isCurrent: () => boolean } | null;
    draggedSourceEnabled: boolean;
};

type DropTargetContext = DeviceParameterDropTargetOptions & {
    canPreview: boolean;
    isPreviewing: boolean;
    enteredTarget: EnteredModulationTarget | null;
    setEnteredTarget: Dispatch<SetStateAction<EnteredModulationTarget | null>>;
    dropCommittedRef: RefObject<boolean>;
    mountedRef: RefObject<boolean>;
    currentTargetRef: RefObject<{ trackId: string; deviceId: string; paramId: string }>;
    targetGenerationRef: RefObject<number>;
};

const hasEnabledModulator = (modulatorId: string): boolean =>
    modulationStore.value?.modulators.some((modulator) => modulator.id === modulatorId && modulator.enabled) ?? false;

const canPreviewDrop = (input: DeviceParameterDropTargetOptions): boolean => {
    if (input.draggedModulatorId === null) {
        return false;
    }
    if (input.draggedSourceAuthority === null) {
        return false;
    }
    if (!input.draggedSourceAuthority.isCurrent()) {
        return false;
    }
    if (!input.draggedSourceEnabled) {
        return false;
    }
    if (!input.param.automatable) {
        return false;
    }
    if (isDiscreteParameter(input.param) || input.param.unit === 'dB') {
        return false;
    }
    return !input.modulations.some((modulation) => modulation.id === input.draggedModulatorId);
};

type PreviewMatchInput = DeviceParameterDropTargetOptions & {
    canPreview: boolean;
    enteredTarget: EnteredModulationTarget | null;
};

const isTargetPreviewing = (input: PreviewMatchInput): boolean => {
    if (!input.canPreview || input.enteredTarget === null) {
        return false;
    }
    const target = input.enteredTarget;
    if (target.modulatorId !== input.draggedModulatorId) {
        return false;
    }
    if (target.trackId !== input.trackId) {
        return false;
    }
    if (target.deviceId !== input.device.id) {
        return false;
    }
    if (target.paramId !== input.param.id) {
        return false;
    }
    if (!target.isCurrentProject()) {
        return false;
    }
    if (target.sourceProjectAuthority !== input.draggedSourceAuthority) {
        return false;
    }
    return target.sourceProjectAuthority.isCurrent();
};

type DisplayedModulationsInput = DeviceParameterDropTargetOptions & {
    isPreviewing: boolean;
    previewColor: string | undefined;
};

const buildDisplayedModulations = ({
    param,
    modulations,
    isPreviewing,
    draggedModulatorId,
    previewColor,
}: DisplayedModulationsInput): ParameterHalo[] => {
    let displayedModulations = param.automatable ? modulations : [];
    if (isPreviewing && draggedModulatorId && previewColor) {
        displayedModulations = [
            ...modulations,
            {
                id: draggedModulatorId,
                amount: 0.5,
                activity: 0,
                color: previewColor,
                preview: true,
            },
        ];
    }
    return displayedModulations;
};

const canAcceptDrop = (context: DropTargetContext): boolean => {
    const target = context.enteredTarget;
    if (target === null || !context.isPreviewing) {
        return false;
    }
    if (!target.isCurrentProject() || !target.sourceProjectAuthority.isCurrent()) {
        return false;
    }
    const preview = modulationDragPreviewStore.value;
    if (preview?.modulatorId !== target.modulatorId) {
        return false;
    }
    if (preview.projectAuthority !== target.sourceProjectAuthority) {
        return false;
    }
    if (context.dropCommittedRef.current) {
        return false;
    }
    return hasEnabledModulator(target.modulatorId);
};

const dropStillValid = (
    context: DropTargetContext,
    target: EnteredModulationTarget,
    targetGeneration: number
): boolean => {
    if (!context.mountedRef.current) {
        return false;
    }
    if (!target.isCurrentProject()) {
        return false;
    }
    if (!target.sourceProjectAuthority.isCurrent()) {
        return false;
    }
    if (context.targetGenerationRef.current !== targetGeneration) {
        return false;
    }
    const current = context.currentTargetRef.current;
    if (current.trackId !== target.trackId) {
        return false;
    }
    if (current.deviceId !== target.deviceId) {
        return false;
    }
    if (current.paramId !== target.paramId) {
        return false;
    }
    return hasEnabledModulator(target.modulatorId);
};

const onDragEnter = (context: DropTargetContext, event: DragEvent<HTMLDivElement>): void => {
    if (!context.canPreview || context.draggedModulatorId === null) {
        return;
    }
    event.preventDefault();
    context.dropCommittedRef.current = false;
    const sourceProjectAuthority = context.draggedSourceAuthority;
    if (!sourceProjectAuthority || !sourceProjectAuthority.isCurrent()) {
        return;
    }
    const authority = captureProjectTransitionAuthority();
    if (!authority.isCurrent()) {
        return;
    }
    context.setEnteredTarget({
        modulatorId: context.draggedModulatorId,
        trackId: context.trackId,
        deviceId: context.device.id,
        paramId: context.param.id,
        isCurrentProject: authority.isCurrent,
        sourceProjectAuthority,
    });
};

const onDragOver = (context: DropTargetContext, event: DragEvent<HTMLDivElement>): void => {
    if (!context.canPreview) {
        return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
};

const onDragLeave = (context: DropTargetContext, event: DragEvent<HTMLDivElement>): void => {
    const relatedTarget = event.relatedTarget;
    if (relatedTarget instanceof Node && event.currentTarget.contains(relatedTarget)) {
        return;
    }
    context.setEnteredTarget(null);
};

const onDrop = (context: DropTargetContext, event: DragEvent<HTMLDivElement>): void => {
    const target = context.enteredTarget;
    if (target === null || !canAcceptDrop(context)) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    context.dropCommittedRef.current = true;
    context.setEnteredTarget(null);
    const targetGeneration = context.targetGenerationRef.current;
    void executeUserAppAction(
        {
            type: 'addMapping',
            payload: {
                modulatorId: target.modulatorId,
                mapping: {
                    targetTrackId: target.trackId,
                    targetDeviceId: target.deviceId,
                    targetParamId: target.paramId,
                    amount: 0.5,
                },
            },
        },
        { shouldExecute: () => dropStillValid(context, target, targetGeneration) }
    );
};

export const useDeviceParameterDropTarget = (options: DeviceParameterDropTargetOptions): DeviceDropTarget => {
    const { param, device, trackId, sourceColors, draggedModulatorId, draggedSourceAuthority, draggedSourceEnabled } =
        options;
    const [enteredTarget, setEnteredTarget] = useState<EnteredModulationTarget | null>(null);
    const dropCommittedRef = useRef(false);
    const mountedRef = useRef(true);
    const currentTargetRef = useRef({ trackId, deviceId: device.id, paramId: param.id });
    const targetGenerationRef = useRef(0);
    const targetKey = `${trackId}|${device.id}|${param.id}`;
    const [enteredScope, setEnteredScope] = useState(targetKey);
    if (enteredScope !== targetKey) {
        setEnteredScope(targetKey);
        setEnteredTarget(null);
    }

    useLayoutEffect(() => {
        targetGenerationRef.current += 1;
        currentTargetRef.current = { trackId, deviceId: device.id, paramId: param.id };
    }, [trackId, device.id, param.id]);

    // An entered target belongs to the drag that entered it; a different, disabled or re-owned source drops it.
    const [enteredDragSource, setEnteredDragSource] = useState({
        modulatorId: draggedModulatorId,
        enabled: draggedSourceEnabled,
        authority: draggedSourceAuthority,
    });
    if (
        enteredDragSource.modulatorId !== draggedModulatorId ||
        enteredDragSource.enabled !== draggedSourceEnabled ||
        enteredDragSource.authority !== draggedSourceAuthority
    ) {
        setEnteredDragSource({
            modulatorId: draggedModulatorId,
            enabled: draggedSourceEnabled,
            authority: draggedSourceAuthority,
        });
        setEnteredTarget(null);
    }

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const canPreview = canPreviewDrop(options);
    const isPreviewing = isTargetPreviewing({ ...options, canPreview, enteredTarget });
    const previewColor = isPreviewing && draggedModulatorId ? sourceColors.get(draggedModulatorId) : undefined;
    const displayedModulations = buildDisplayedModulations({ ...options, isPreviewing, previewColor });
    const context: DropTargetContext = {
        ...options,
        canPreview,
        isPreviewing,
        enteredTarget,
        setEnteredTarget,
        dropCommittedRef,
        mountedRef,
        currentTargetRef,
        targetGenerationRef,
    };

    return {
        displayedModulations,
        handleDragEnter: (event) => onDragEnter(context, event),
        handleDragOver: (event) => onDragOver(context, event),
        handleDragLeave: (event) => onDragLeave(context, event),
        handleDrop: (event) => onDrop(context, event),
    };
};
