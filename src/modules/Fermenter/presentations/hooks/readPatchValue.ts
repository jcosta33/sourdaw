import { type FermenterPatch } from '../../models/FermenterPatch';

type NumericPatchKey = {
    [Key in keyof FermenterPatch]-?: FermenterPatch[Key] extends number ? Key : never;
}[keyof FermenterPatch];

/** A patch value as the store holds it at the moment of asking. A render can lag behind the last write. */
export type ReadPatchValue = (key: NumericPatchKey) => number;
