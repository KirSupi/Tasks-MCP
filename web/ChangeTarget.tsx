import { createContext, useContext } from "react";

export type ChangeTarget = { kind: string; source_id: string };

export const ChangeTargetContext = createContext<ChangeTarget | null>(null);

export function useChangeTarget(): ChangeTarget | null {
  return useContext(ChangeTargetContext);
}
