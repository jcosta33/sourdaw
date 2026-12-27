export type CvGateAppAction =
    | {
          type: 'addCvOutput';
          payload: {
              name: string;
              channel: number;
              type: string;
              outputId?: string;
              expectedChannelFree?: true;
          };
      }
    | {
          type: 'removeCvOutput';
          payload: {
              outputId: string;
              expectedOutput?: {
                  name: string;
                  outputChannel: number;
                  type: string;
                  minVoltage: number;
                  maxVoltage: number;
                  value: number;
                  active: boolean;
              };
          };
      };

declare module '#/utils/handlerContract' {
    // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration-merging target: a type alias cannot merge
    interface AppActionRegistry {
        cvGate: CvGateAppAction;
    }
}
