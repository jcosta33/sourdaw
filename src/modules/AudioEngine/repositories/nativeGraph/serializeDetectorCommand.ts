/** Live CLAP input address used by the native-only graph contract. */
type NativeClapDetectorTarget = Readonly<{
    deviceId: string;
    instanceId: string;
    engineIncarnation: string;
    portId: number;
}> &
    (
        | Readonly<{ enginePluginId: number }>
        | Readonly<{ projectEndpoint: Readonly<{ trackId: string; descriptorId: string; stoppedFence: number }> }>
    );

/** Live VST3 input address used by the native-only graph contract. */
type NativeVst3DetectorTarget = Readonly<{
    deviceId: string;
    instanceId: string;
    engineIncarnation: string;
}> &
    (
        | Readonly<{ enginePluginId: number; portIdentity: number }>
        | Readonly<{
              projectEndpoint: Readonly<{
                  trackId: string;
                  descriptorId: string;
                  portName: string;
                  stoppedFence: number;
              }>;
          }>
    );

export type NativeDetectorWireCommand =
    | Readonly<{
          kind: 'connect-clap-detector';
          sourceStripId: string;
          sourceChannel: 'left' | 'right';
          target: NativeClapDetectorTarget;
      }>
    | Readonly<{ kind: 'disconnect-clap-detector'; target: NativeClapDetectorTarget }>
    | Readonly<{
          kind: 'connect-vst3-detector';
          sourceStripId: string;
          sourceChannel: 'left' | 'right';
          target: NativeVst3DetectorTarget;
      }>
    | Readonly<{ kind: 'disconnect-vst3-detector'; target: NativeVst3DetectorTarget }>;
