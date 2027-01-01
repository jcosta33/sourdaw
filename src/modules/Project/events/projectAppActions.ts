import { type PanLawDb } from '#/utils/audioLevelLaw';

export type ProjectAppAction =
    | { type: 'createProjectFromTemplate'; payload: { templateId: string } }
    | {
          type: 'setProductionBrief';
          payload: {
              expectedRevision: number;
              brief: unknown;
          };
      }
    | {
          /**
           * User-initiated repair of a repair-required project (issue #3573):
           * re-projects every slot from the document. The one action type
           * the repair-required admission gate admits while it holds; a
           * user route only, deliberately absent from the agent surface.
           */
          type: 'repairProjectData';
          payload?: undefined;
      }
    | {
          type: 'setProjectTuning';
          payload: {
              tuning: {
                  name: string;
                  frequencies: number[];
              };
              expectedTuning?: {
                  name: string;
                  frequencies: number[];
              };
          };
      }
    | {
          type: 'setProjectPanLaw';
          payload: {
              panLawDb: PanLawDb;
              expectedPanLawDb?: PanLawDb;
          };
      };

declare module '#/utils/handlerContract' {
    // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration-merging target: a type alias cannot merge
    interface AppActionRegistry {
        project: ProjectAppAction;
    }
}
