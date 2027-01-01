export type LinkedAutomationRelease = {
    defer: (restore: () => void) => void;
    readValue: (
        deviceId: string,
        paramId: string
    ) => { source: 'automation' | 'modulation'; value: number } | undefined;
    recordModulation: (deviceId: string, paramId: string) => void;
};
