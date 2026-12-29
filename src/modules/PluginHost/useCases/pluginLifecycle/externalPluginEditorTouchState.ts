type Address = Readonly<{
    instanceId: string;
    parameterId: number;
    generation: number;
    gesture: number;
}>;

export type ExternalPluginEditorTouch = Address & (
    | Readonly<{ kind: 'value'; value: number }>
    | Readonly<{ kind: 'release' | 'cancel' }>
);

export const externalPluginEditorTouchState = {
    nextGesture: 1,
    activations: new Map<string, { generation: number; gestures: Map<number, number> }>(),
    observers: new Set<(event: ExternalPluginEditorTouch) => void>(),
};
