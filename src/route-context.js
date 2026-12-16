const {AsyncLocalStorage} = require('async_hooks')

/**
 * Carries the routes of one fetch to the requests it makes, so no provider method needs another argument.
 * The store is `{fetchRoutes, preferredRoute}`; outside `runOnRoute` there is no store and requests rotate as before.
 * @type {AsyncLocalStorage<{fetchRoutes: {broken: Set<string>}, preferredRoute: (string|undefined)}>}
 */
const routeContext = new AsyncLocalStorage()

/**
 * One per fetch: the routes found broken during it. The next fetch starts empty, so a gateway that recovered is used
 * again.
 * @returns {{broken: Set<string>}} broken holds `${gatewayUrl}|${host}` keys
 */
function createFetchRoutes() {
    return {broken: new Set()}
}

/**
 * Whether one exact route is broken in the fetch. The requests of one fetch go to one exchange host, so every key in
 * the set is for that host: the gateway part of each key is compared exactly, never as a prefix. A host has no `|`,
 * so the key's gateway is all before its last `|`. The direct route is never broken.
 * @param {{broken: Set<string>}} fetchRoutes - the fetch's routes
 * @param {string|undefined} route - gateway url, or undefined for direct
 * @returns {boolean}
 */
function isRouteBroken(fetchRoutes, route) {
    if (route === undefined)
        return false
    for (const key of fetchRoutes.broken) {
        if (key.slice(0, key.lastIndexOf('|')) === route)
            return true
    }
    return false
}

/**
 * @param {{broken: Set<string>}} fetchRoutes - the fetch's routes
 * @param {string|undefined} preferredRoute - gateway url to try first, or undefined for direct
 * @param {function(): Promise<any>} fn - the work to run on that route
 * @returns {Promise<any>}
 */
function runOnRoute(fetchRoutes, preferredRoute, fn) {
    return routeContext.run({fetchRoutes, preferredRoute}, fn)
}

module.exports = {routeContext, createFetchRoutes, isRouteBroken, runOnRoute}
