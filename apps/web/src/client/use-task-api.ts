import { useEffect, useState } from "react";
import type { TaskApi } from "./task-api.ts";

/**
 * ToDo の機能フラグを読み終えて決まったタスクの API（ADR 0038）。決まるまでは `undefined` で、ホームは待たずに出す。
 * フラグがオフの人と、この端末の記録先では、決まったあとも `undefined`
 */
export const useTaskApi = (pending: Promise<TaskApi | undefined>): TaskApi | undefined => {
  const [api, setApi] = useState<TaskApi | undefined>(undefined);
  useEffect(() => {
    let current = true;
    void pending.then((settled) => {
      if (current) {
        setApi(settled);
      }
    });
    return () => {
      current = false;
    };
  }, [pending]);
  return api;
};
