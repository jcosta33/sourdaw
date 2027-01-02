export type ClapAuxReturn =
    | Readonly<{
          sourceTrackId: string;
          deviceId: string;
          pluginId: string;
          direction: 'output';
          portId: number;
          busId: string;
      }>
    | Readonly<{
          sourceTrackId: string;
          deviceId: string;
          pluginId: string;
          direction: 'output';
          portName: string;
          busId: string;
      }>;

export type RoutingAppAction = {
    type: 'setClapAuxReturn';
    payload: { route: ClapAuxReturn | null; expectedRoute: ClapAuxReturn | null };
};

declare module '#/utils/handlerContract' {
    // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration-merging target: a type alias cannot merge
    interface AppActionRegistry {
        routing: RoutingAppAction;
    }
}
