import { yeastProcessorDescriptors } from './executableDescriptors/yeastProcessorDescriptors';

/** Identifies the owner-defined Yeast rack command family. */
export function isYeastProcessorActionType(type: string): boolean {
    return yeastProcessorDescriptors.some((descriptor) => descriptor.actionType === type);
}
