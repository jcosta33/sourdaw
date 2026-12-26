import { type YeastProcessorInfo } from '../models/YeastState';

export function cloneYeastProcessors(processors: readonly YeastProcessorInfo[]): YeastProcessorInfo[] {
    return processors.map((processor) => ({
        ...structuredClone(processor),
        id: `${processor.type}-${crypto.randomUUID()}`,
    }));
}
