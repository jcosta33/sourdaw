import { type CommittedLoopSlot } from '#/utils/loopStationProjectData';

type LoopPad = Pick<CommittedLoopSlot, 'id' | 'trackId' | 'row' | 'column'>;
type EditLoopStationSlot =
    | { kind: 'create'; pad: LoopPad }
    | { kind: 'remove'; slotId: string }
    | { kind: 'clear'; slotId: string; expectedBufferId?: string }
    | { kind: 'restore'; pad: LoopPad; committed: CommittedLoopSlot; expectedBufferId?: string }
    | { kind: 'completeTake'; slotId: string; token: string };

export type SessionLauncherAppAction =
    | {
          type: 'toggleLoopRecord';
          payload:
              | { slotId: string; feedback?: number; direction?: never }
              | { slotId: string; direction: 'undo' | 'redo'; feedback?: never };
      }
    | { type: 'editLoopStationSlot'; payload: EditLoopStationSlot }
    | { type: 'triggerScene'; payload: { column: number } };

declare module '#/utils/handlerContract' {
    // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration-merging target: a type alias cannot merge
    interface AppActionRegistry {
        sessionLauncher: SessionLauncherAppAction;
    }
}
