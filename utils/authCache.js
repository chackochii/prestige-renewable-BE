// A short-lived cache of "who is this token?" for tokenValidator.
//
// Every authenticated request used to read the user (and the business units
// they belong to) from the database before doing anything else. The answer
// hardly ever changes, so it is kept in memory for a short while instead.
//
// What keeps it honest:
//  - It only ever holds active users. A disabled or deleted account is looked
//    up again every time, so it is refused as soon as it is found.
//  - Anything that saves a user, their unit assignments or a business unit
//    clears the entry straight away (installAuthCacheHooks below), so on this
//    server a disabled account, a changed role or a moved unit takes effect on
//    the next request, not when the entry runs out.
//  - Entries run out after AUTH_CACHE_TTL_SECONDS (default 30; 0 turns the
//    cache off). That is the longest a change can go unseen by ANOTHER server
//    process, which cannot see this one's memory — keep it short if the API
//    ever runs on more than one.
//  - Callers get their own copy each time, so one request changing req.user
//    cannot leak into the next.

const DEFAULT_TTL_SECONDS = 30;
const MAX_ENTRIES = 1000;

const ttlFromEnv = () => {
    const raw = process.env.AUTH_CACHE_TTL_SECONDS;
    if (raw === undefined || raw === "") return DEFAULT_TTL_SECONDS * 1000;
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : DEFAULT_TTL_SECONDS * 1000;
};

/** A cache with its own clock and limits, so it can be tested without waiting. */
export const createUserCache = ({ ttlMs = ttlFromEnv(), maxEntries = MAX_ENTRIES, now = Date.now } = {}) => {
    const entries = new Map(); // user id (string) → { at, value }

    return {
        get(id) {
            if (!ttlMs) return null;
            const key = String(id);
            const entry = entries.get(key);
            if (!entry) return null;
            if (now() - entry.at >= ttlMs) {
                entries.delete(key);
                return null;
            }
            return structuredClone(entry.value);
        },
        set(id, value) {
            if (!ttlMs) return;
            if (entries.size >= maxEntries) entries.delete(entries.keys().next().value); // oldest first
            entries.set(String(id), { at: now(), value: structuredClone(value) });
        },
        delete(id) {
            entries.delete(String(id));
        },
        clear() {
            entries.clear();
        },
        get size() {
            return entries.size;
        },
    };
};

export const userCache = createUserCache();

// Forget one user (or everyone, with no id). Done twice when a transaction is
// open: now, and again once it commits — a request that slipped in between
// could otherwise read the old row and cache it for another 30 seconds.
const forget = (userId, options) => {
    const run = () => (userId === null || userId === undefined ? userCache.clear() : userCache.delete(userId));
    run();
    options?.transaction?.afterCommit?.(run);
};

/**
 * Registers the hooks that clear cached users when the data behind them is
 * saved: the user row, the user↔unit links, and the business units. Bulk
 * writes do not say which rows they touched, so they clear everything.
 */
export const installAuthCacheHooks = ({ User, UserBusinessUnit, BusinessUnit }) => {
    const oneUser = (instance, options) => forget(instance?.id, options);
    const oneLink = (instance, options) => forget(instance?.userId, options);
    // Bulk hooks are called (options) or (instances, options): options is always last.
    const everyone = (...args) => forget(null, args.at(-1));

    for (const hook of ["afterSave", "afterDestroy", "afterRestore"]) {
        User.addHook(hook, "authCacheUser", oneUser);
        UserBusinessUnit.addHook(hook, "authCacheLink", oneLink);
        BusinessUnit.addHook(hook, "authCacheUnit", everyone);
    }
    for (const hook of ["afterBulkCreate", "afterBulkUpdate", "afterBulkDestroy", "afterBulkRestore"]) {
        User.addHook(hook, "authCacheUserBulk", everyone);
        UserBusinessUnit.addHook(hook, "authCacheLinkBulk", everyone);
        BusinessUnit.addHook(hook, "authCacheUnitBulk", everyone);
    }
};
