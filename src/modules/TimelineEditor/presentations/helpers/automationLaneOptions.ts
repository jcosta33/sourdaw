export type AutomationLaneMode =
    | { kind: 'velocity' }
    | { kind: 'probability' }
    | { kind: 'cc'; controller: number; label: string }
    | { kind: 'pitchBend' }
    | { kind: 'pressure' }
    | { kind: 'slide' };

export const AUTOMATION_LANE_OPTIONS: { value: string; label: string; mode: AutomationLaneMode }[] = [
    { value: 'velocity', label: 'Velocity', mode: { kind: 'velocity' } },
    { value: 'probability', label: 'Probability', mode: { kind: 'probability' } },
    { value: 'pressure', label: 'Pressure', mode: { kind: 'pressure' } },
    { value: 'slide', label: 'Slide (CC74)', mode: { kind: 'slide' } },
    { value: 'cc1', label: 'CC 1 (Mod Wheel)', mode: { kind: 'cc', controller: 1, label: 'Mod Wheel' } },
    { value: 'cc7', label: 'CC 7 (Volume)', mode: { kind: 'cc', controller: 7, label: 'Volume' } },
    { value: 'cc10', label: 'CC 10 (Pan)', mode: { kind: 'cc', controller: 10, label: 'Pan' } },
    { value: 'cc11', label: 'CC 11 (Expression)', mode: { kind: 'cc', controller: 11, label: 'Expression' } },
    { value: 'cc64', label: 'CC 64 (Sustain)', mode: { kind: 'cc', controller: 64, label: 'Sustain' } },
    { value: 'pitchBend', label: 'Pitch Bend', mode: { kind: 'pitchBend' } },
];
