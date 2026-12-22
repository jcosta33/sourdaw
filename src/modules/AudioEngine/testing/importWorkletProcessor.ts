/**
 * Loads a worklet processor into the worklet scope a spec has installed
 * (`installWorkletGlobals`), by the name the processor registers under.
 *
 * Production reaches a processor only through `audioWorklet.addModule`, so a
 * spec outside `worklets/` names the processor and never imports its file.
 */
const PROCESSOR_MODULE_LOADERS = {
    'bacteria-processor': () => import('../worklets/bacteriaProcessor'),
    'bitcrusher-rate-processor': () => import('../worklets/bitcrusherRateProcessor'),
    'crust-processor': () => import('../worklets/crustProcessor'),
    'gluten-processor': () => import('../worklets/glutenProcessor'),
    'grinder-processor': () => import('../worklets/grinderProcessor'),
    'knead-processor': () => import('../worklets/kneadProcessor'),
    'levain-processor': () => import('../worklets/levainProcessor'),
    'metering-processor': () => import('../worklets/meteringProcessor'),
    'proof-chamber-processor': () => import('../worklets/proofChamberProcessor'),
    'proof-processor': () => import('../worklets/proofProcessor'),
    'recording-processor': () => import('../worklets/recordingProcessor'),
    'toaster-processor': () => import('../worklets/toasterProcessor'),
} as const;

export type WorkletProcessorName = keyof typeof PROCESSOR_MODULE_LOADERS;

export async function importWorkletProcessor(name: WorkletProcessorName): Promise<void> {
    await PROCESSOR_MODULE_LOADERS[name]();
}
