/** Shared admission gate for unified, legacy and cron work in this API instance. */
export const syncAccountLocks = new Set<string>();
