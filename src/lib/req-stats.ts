import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per request: how many database queries it ran and how long they took in all. Shown on
 * each request's log line ("db 4q 12ms"), to spot slow or chatty endpoints.
 */
export type ReqStats = { queries: number; dbMs: number };
export const reqStats = new AsyncLocalStorage<ReqStats>();

export function countQuery(ms: number) {
  const s = reqStats.getStore();
  if (!s) return;
  s.queries++;
  s.dbMs += ms;
}
