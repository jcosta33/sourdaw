export type ArrangementMarkerAppAction =
    | {
          type: 'addMarker';
          /** `index`, `beforeId` and `afterId` place the marker among its neighbours: before `beforeId`,
           *  else after `afterId`, else at `index` (clamped to the list length); absent appends.
           *  `removeMarker`'s inverse sets them so undo restores the order. */
          payload: {
              beat: number;
              name: string;
              markerId?: string;
              color?: string;
              index?: number;
              beforeId?: string;
              afterId?: string;
              expectedAbsent?: true;
          };
      }
    | {
          type: 'removeMarker';
          payload: { markerId: string; expectedBeat?: number; expectedName?: string; expectedColor?: string };
      }
    | { type: 'setMarkerColor'; payload: { markerId: string; color: string; expectedColor?: string } }
    | {
          type: 'addSection';
          /** `index`, `beforeId` and `afterId` place the section among its neighbours: before `beforeId`,
           *  else after `afterId`, else at `index` (clamped to the list length); absent appends.
           *  `removeSection`'s inverse sets them so undo restores the order. */
          payload: {
              startBeat: number;
              endBeat: number;
              name: string;
              sectionId?: string;
              color?: string;
              index?: number;
              beforeId?: string;
              afterId?: string;
              expectedAbsent?: true;
          };
      }
    | {
          type: 'removeSection';
          payload: {
              sectionId: string;
              expectedStartBeat?: number;
              expectedEndBeat?: number;
              expectedName?: string;
              expectedColor?: string;
          };
      }
    | { type: 'renameSection'; payload: { sectionId: string; name: string; expectedName?: string } }
    | { type: 'renameMarker'; payload: { markerId: string; name: string; expectedName?: string } }
    | { type: 'moveMarker'; payload: { markerId: string; beat: number; expectedBeat?: number } }
    | { type: 'moveSection'; payload: { sectionId: string; startBeat: number; expectedStartBeat?: number } }
    | {
          type: 'resizeSection';
          payload: {
              sectionId: string;
              startBeat: number;
              endBeat: number;
              expectedStartBeat?: number;
              expectedEndBeat?: number;
          };
      }
    | { type: 'setSectionColor'; payload: { sectionId: string; color: string; expectedColor?: string } }
    | {
          type: 'reorderSection';
          payload: { sectionId: string; direction: 'left' | 'right'; expectedNeighborId?: string };
      }
    | {
          /** Internal guarded inverse for `reorderSection` and `resizeSection`:
           *  restores each named section's exact prior beat span and, where the
           *  list still allows, its position. Recorded as its own undo entry when
           *  reverted from Action History; never invoked directly. */
          type: 'restoreSectionBeats';
          payload: {
              sections: Array<{
                  sectionId: string;
                  startBeat: number;
                  endBeat: number;
                  index: number;
                  expectedStartBeat?: number;
                  expectedEndBeat?: number;
              }>;
          };
      };

declare module '#/utils/handlerContract' {
    // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration-merging target: a type alias cannot merge
    interface AppActionRegistry {
        arrangementMarker: ArrangementMarkerAppAction;
    }
}
