export function isNativeGlutenAutomationLeaf(deviceType: string | undefined | null, paramId: string): boolean {
    return deviceType === 'gluten' && (paramId === 'amount' || paramId === 'threshold' || paramId === 'ratio');
}
