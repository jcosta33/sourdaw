import { type RuntimeAction, type RuntimeActionType } from '../../models/RuntimeAction';

export type Extract2<ActionUnion, TypeString> = ActionUnion extends { type: TypeString } ? ActionUnion : never;
export type PayloadOf<ActionType extends RuntimeActionType> =
    Extract2<RuntimeAction, ActionType> extends { payload: infer P } ? P : undefined;

export type PayloadValidator<ActionType extends RuntimeActionType> = (
    payload: unknown
) => payload is PayloadOf<ActionType>;

export type PayloadValidatorPool = {
    [ActionType in RuntimeActionType]?: PayloadValidator<ActionType> | 'unchecked';
};
