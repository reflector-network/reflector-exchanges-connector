/*eslint-disable class-methods-use-this */
const BinancePriceProvider = require('./providers/binance-price-provider')
const BybitPriceProvider = require('./providers/bybit-price-provider')
const OkxPriceProvider = require('./providers/okx-price-provider')
const KrakenPriceProvider = require('./providers/kraken-price-provider')
const CoinbasePriceProvider = require('./providers/coinbase-price-provider')
const GatePriceProvider = require('./providers/gate-price-provider')
const BitstampPriceProvider = require('./providers/bitstamp-price-provider')
const CryptoComPriceProvider = require('./providers/cryptocom-price-provider')
const KucoinPriceProvider = require('./providers/kucoin-price-provider')
const BitgetPriceProvider = require('./providers/bitget-price-provider')
const WhitebitPriceProvider = require('./providers/whitebit-price-provider')
const Asset = require('./models/asset')
const Pair = require('./models/pair')
const TradeData = require('./models/trade-data')
const PriceProviderBase = require('./providers/price-provider-base')
const RequestError = require('./providers/request-error')
const {convertCandles, getRoute, describeRate, stablecoins, rateLookback} = require('./conversion')
const {createFetchRoutes, isRouteBroken, runOnRoute} = require('./route-context')

/**
 * @typedef {import('./models/trade-data')} TradeData
 * @typedef {import('./providers/price-provider-base')} PriceProviderBase
 * @typedef {import('./providers/price-provider-base').Market} Market
 * @typedef {import('./conversion').Route} Route
 */

/**
 * @typedef {TradeData[]} AssetTradeData
 * An array of trades from multiple sources for a single asset.
 */

/**
 * @typedef {AssetTradeData[]} TimestampTradeData
 * An array of asset trade data for a single timestamp.
 */

/**
 * @typedef {TimestampTradeData[]} AggregatedTradeData
 * An array of timestamped trade data for multiple assets.
 */

/**
 * @typedef {Object} FetchOptions
 * @property {number} [batchSize] - number of lanes: with gateways at most one per gateway, without them all direct;
 * 0 or less starts every request at once
 * @property {number} [batchDelay] - minimum milliseconds between two starts on one lane's route
 * @property {string[]} [sources] - list of sources to fetch data from
 * @property {number} [timeout] - request timeout
 * @property {number} [deadline] - time limit for the whole fetch, in milliseconds; requests still running then are ignored
 * @property {('first'|'combine')} [marketMode] - read only the first market a source has for a pair (default), or sum
 * the volumes of all its markets for the pair, one per quote currency
 * @property {number} [conversionSteps] - how far a source may go for the dollar rate of a market priced in USDT or USDC:
 * 0 reads those coins as dollars, 1 (default) converts with the coin's own market against dollars only, 2 also goes
 * through the other coin when there is no such market. Every node must use the same value
 */

//one exchange that hangs must not hold back the others: after the deadline the fetch returns what has answered, and every
//pair still running counts as a failed request. 45 s keeps the fetch well inside the node's 90 s budget
const fetchDeadline = 45000

const defaultFetchOptions = {
    batchSize: 10,
    batchDelay: 2000,
    sources: ['binance', 'bybit', 'coinbase', 'kraken', 'okx', 'bitstamp', 'cryptocom', 'kucoin', 'bitget', 'whitebit'], //ignore gate for now
    deadline: fetchDeadline,
    marketMode: 'first',
    conversionSteps: 1
}

const marketModes = ['first', 'combine']

//the number itself: a string such as '2' is not accepted
const conversionStepValues = [0, 1, 2]

/**
 * @typedef {Object} PriceData
 * @property {BigInt} price
 * @property {string[]} sources
 */

const supportedProviders = [
    new BinancePriceProvider(),
    new BybitPriceProvider(),
    new OkxPriceProvider(),
    new KrakenPriceProvider(),
    new GatePriceProvider(),
    new CoinbasePriceProvider(),
    new BitstampPriceProvider(),
    new CryptoComPriceProvider(),
    new KucoinPriceProvider(),
    new BitgetPriceProvider(),
    new WhitebitPriceProvider()
]

/**
 * @param {string[]} assets - list of asset names
 * @param {string} baseAsset - base asset name
 * @returns {Pair[]}
 */
function getPairs(assets, baseAsset) {
    const base = new Asset(baseAsset)
    return assets.map(asset => new Pair(base, new Asset(asset)))
}

/**
 * @param {number} batchSize - the lane count asked for
 * @returns {number} the whole number of lanes; 0 means no pacing: 0 or less, or not a finite number
 */
function getLaneCount(batchSize) {
    return Number.isFinite(batchSize) && batchSize >= 1 ? Math.floor(batchSize) : 0
}

/**
 * @param {Array<string|undefined>} routes - the configured routes, as `getConfiguredRoutes` gives them
 * @returns {boolean} true when no gateways are configured: the direct route is the only one
 */
function hasNoGateways(routes) {
    return routes.length === 1 && routes[0] === undefined
}

/**
 * The route of each lane. A lane sends one request at a time, first through its own route. With gateways there is one
 * lane per route, in config order, so two lanes never share a gateway. Without gateways every lane goes direct.
 * @param {Array<string|undefined>} routes - the configured routes, as `getConfiguredRoutes` gives them
 * @param {number} laneCount - lanes asked for, as `getLaneCount` gives it; 0: one lane per request, all at once
 * @param {number} requestCount - requests in the queue
 * @returns {Array<string|undefined>} gateway url of each lane, undefined for direct
 */
function getLaneRoutes(routes, laneCount, requestCount) {
    if (routes.length === 0) //gateways configured and none usable: no lane, so nothing is sent
        return []
    if (laneCount === 0) //no pacing: every request starts at once, the routes taken in turn
        return Array.from({length: requestCount}, (_, i) => routes[i % routes.length])
    if (hasNoGateways(routes))
        return Array.from({length: laneCount}, () => undefined)
    return routes.slice(0, laneCount)
}

/**
 * The start slot key of a direct lane when no gateways are configured. Each such lane has a slot of its own, so up to
 * `batchSize` direct requests start per `batchDelay`; lane i of one call and lane i of another share lane i's slot.
 * A gateway url always has a scheme, so it never equals this key.
 * @param {number} laneIndex - index of the lane in its call
 * @returns {string}
 */
function directLaneSlot(laneIndex) {
    return `direct lane ${laneIndex}`
}

/**
 * @typedef {Object} MarketRequest
 * @property {number} pairIndex - index of the pair in the requested list
 * @property {Pair} pair - pair the market belongs to
 * @property {Market|null} market - market to read; null when the source has none for the pair, which costs no request
 */

/**
 * One request per pair in `first` mode, one per market in `combine` mode. A pair without a market gets one entry with a
 * null market, which is answered without a request.
 * @param {PriceProviderBase} provider - provider with loaded markets
 * @param {Pair[]} pairs - pairs to fetch
 * @param {string} marketMode - first or combine
 * @returns {MarketRequest[]}
 */
function getMarketRequests(provider, pairs, marketMode) {
    const requests = []
    pairs.forEach((pair, pairIndex) => {
        const markets = provider.getMarkets(pair)
        const selected = marketMode === 'combine' ? markets : markets.slice(0, 1)
        if (selected.length === 0)
            requests.push({pairIndex, pair, market: null})
        for (const market of selected)
            requests.push({pairIndex, pair, market})
    })
    return requests
}

/**
 * @param {string[]} sources - list of provider names to include
 * @returns {PriceProviderBase[]} matching provider instances
 */
function getSupportedProviders(sources) {
    return supportedProviders.filter(provider => sources.includes(provider.name))
}


const maxAttempts = 3
const retryDelay = 200
const marketsWindow = 60 * 60 * 1000

//start of the latest request on each route of each provider (by provider, then by gateway url, undefined for direct;
//without gateways, by direct lane: directLaneSlot), reserved in advance, so starts on one route stay apart across calls too
const laneStarts = new Map()

/**
 * @param {number} ms - delay in milliseconds
 * @returns {Promise<void>}
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * @param {Promise<any>} promise - work to wait for; must not reject
 * @param {number} deadlineAt - epoch milliseconds
 * @returns {Promise<boolean>} true if the deadline came first
 */
async function settleBefore(promise, deadlineAt) {
    let timer = null
    const expired = new Promise(resolve => {
        timer = setTimeout(() => resolve(true), Math.max(0, deadlineAt - Date.now()))
    })
    try {
        return await Promise.race([promise.then(() => false), expired])
    } finally {
        clearTimeout(timer)
    }
}

/**
 * @param {PriceProviderBase} provider - source of the candle
 * @param {number} ts - candle timestamp in seconds
 * @returns {TradeData} a zero-volume completed candle, the node's representation of "no data"
 */
function emptyCandle(provider, ts) {
    return new TradeData({ts, volume: 0, quoteVolume: 0, inversed: false, source: provider.name, completed: true})
}

/**
 * @param {PriceProviderBase} provider - source
 * @param {number} timestamp - first candle timestamp in seconds
 * @param {number} timeframe - timeframe in minutes
 * @param {number} count - number of candles
 * @returns {TradeData[]}
 */
function emptyCandles(provider, timestamp, timeframe, count) {
    return Array.from({length: count}, (_, i) => emptyCandle(provider, timestamp + i * timeframe * 60))
}

/**
 * Fetches one market of a pair from one provider. Retries only retryable transport failures and unconfirmed candles
 * (with a linear back-off). No retry starts after the deadline.
 * @param {PriceProviderBase} provider - provider to query
 * @param {Pair} pair - pair to fetch
 * @param {Market|null} [market] - market to read; see `getTradesData`
 * @param {number} timestamp - first candle timestamp in seconds
 * @param {number} timeframe - timeframe in minutes
 * @param {number} count - number of candles
 * @param {number} timeout - request timeout in milliseconds
 * @param {number} [deadlineAt] - epoch milliseconds after which no retry starts
 * @returns {Promise<TradeData[]|null>} `count` candles, those still unconfirmed after the last attempt left unconfirmed;
 * null when no attempt returned data
 */
async function fetchMarketTradesData(provider, pair, market, timestamp, timeframe, count, timeout, deadlineAt = Infinity) {
    const label = market ? `${pair.name} (${market.symbol})` : pair.name
    const errors = []
    let lastTradesData = null
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (attempt > 1 && Date.now() >= deadlineAt)
            break
        try {
            const tradesData = await provider.getTradesData(pair, timestamp, timeframe, count, timeout, market)
            if (!tradesData) {
                console.debug(`No data for ${label} from ${provider.name}`)
                return emptyCandles(provider, timestamp, timeframe, count)
            }
            if (tradesData.every(trade => trade.completed))
                return tradesData
            lastTradesData = tradesData
            console.debug(`Incomplete data for ${label} from ${provider.name}. ${attempt < maxAttempts ? 'Retrying...' : 'Keeping the confirmed candles.'}`)
        } catch (error) {
            errors.push(error.message)
            if (!(error instanceof RequestError) || !error.retryable)
                break
        }
        if (attempt < maxAttempts)
            await sleep(retryDelay * attempt)
    }
    if (errors.length > 0)
        console.warn(`Failed to get data for ${label} from ${provider.name}: ${errors.join(', ')}`)
    return lastTradesData
}

/**
 * @param {any} error - a rejection, which can be anything; it is never printed itself
 * @returns {string} its message when it has one, otherwise a fixed text
 */
function failureReason(error) {
    try {
        const message = error?.message
        return typeof message === 'string' && message !== '' ? message : 'unknown error'
    } catch (e) { //reading the message can throw too
        return 'unknown error'
    }
}

/**
 * Asks once whether a rate market is tradable. A request that fails, times out or throws is no answer: it is written as
 * a warning and the promise still resolves, also when the warning cannot be written and when it settles after the
 * fetch has returned.
 * @param {PriceProviderBase} provider - exchange to ask
 * @param {string} symbol - the exchange's own symbol of the market
 * @param {number} timeout - request timeout in milliseconds
 * @returns {Promise<boolean|undefined>} true when tradable; false when not tradable or the exchange does not have the
 * market; undefined when there was no answer
 */
async function getMarketStatus(provider, symbol, timeout) {
    try {
        return await provider.isMarketTradable(symbol, timeout)
    } catch (error) {
        try {
            console.warn(`Failed to get the market status of ${symbol} from ${provider.name}: ${failureReason(error)}`)
        } catch (e) { //a warning that fails changes nothing: there was still no answer
        }
        return undefined
    }
}

/**
 * Turns the candles of a pair's markets into the provider's `count` candles for the pair, so the aggregated matrix
 * stays dense. Each minute is the exact sum of the confirmed candles of the markets that returned data: a market that
 * failed, or a candle still unconfirmed, is left out, and a minute with nothing left is blank. A node that missed a
 * market reports a smaller sum that the other nodes do not confirm, just as they would not confirm a blank one; when
 * every node missed the same market, their smaller sums agree and the source still counts.
 * @param {PriceProviderBase} provider - source of the candles
 * @param {Array<TradeData[]|null>} marketsTradesData - candles of each market, as `fetchMarketTradesData` returns them
 * @param {number} timestamp - first candle timestamp in seconds
 * @param {number} timeframe - timeframe in minutes
 * @param {number} count - number of candles
 * @returns {TradeData[]}
 */
function mergeMarketsTradesData(provider, marketsTradesData, timestamp, timeframe, count) {
    const fetched = marketsTradesData.filter(tradesData => tradesData)
    if (fetched.length === 0)
        return emptyCandles(provider, timestamp, timeframe, count)
    if (fetched.length === 1)
        return fetched[0].map(trade => trade.completed ? trade : emptyCandle(provider, trade.ts))
    return Array.from({length: count}, (_, i) => {
        const ts = timestamp + i * timeframe * 60
        const trades = fetched
            .map(tradesData => tradesData[i])
            .filter(trade => trade && trade.completed && trade.ts === ts)
        if (trades.length === 0)
            return emptyCandle(provider, ts)
        let volume = 0n
        let quoteVolume = 0n
        for (const trade of trades) {
            volume += trade.volume
            quoteVolume += trade.quoteVolume
        }
        return new TradeData({ts, volume, quoteVolume, inversed: false, source: provider.name, completed: true})
    })
}

/**
 * Waits for the next start slot of a provider's route. Two requests of one provider start on one route at least
 * `batchDelay` apart whichever lane or call they belong to, so a call that follows another one right away, or runs next
 * to it, does not double the request rate through a gateway. The slot is reserved before the wait, so concurrent lanes
 * and calls on the same route take turns. Without gateways each direct lane has a slot of its own (`directLaneSlot`).
 * @param {PriceProviderBase} provider - provider about to send a request
 * @param {string|undefined} slotKey - gateway url of the lane, undefined for direct; without gateways, the lane's
 * `directLaneSlot`
 * @param {number} batchDelay - minimum milliseconds between two starts on the slot
 * @returns {Promise<void>}
 */
async function waitForLaneSlot(provider, slotKey, batchDelay) {
    let starts = laneStarts.get(provider)
    if (!starts) {
        starts = new Map()
        laneStarts.set(provider, starts)
    }
    const now = Date.now()
    const previous = starts.get(slotKey)
    const slot = previous === undefined || !(batchDelay > 0) ? now : Math.max(now, previous + batchDelay)
    starts.set(slotKey, slot)
    if (slot > now)
        await sleep(slot - now)
}

/**
 * Reloads the market list when the provider has none or its list was loaded in an earlier one-hour wall-clock window, so
 * every node refreshes in the first tick after the same boundary and picks the same symbols.
 * @param {PriceProviderBase} provider - provider whose markets may be stale
 * @param {number} timeout - request timeout in milliseconds
 * @param {number} [deadlineAt] - epoch milliseconds after which no retry starts
 * @returns {Promise<void>}
 */
async function ensureMarketLoaded(provider, timeout, deadlineAt = Infinity) {
    const currentWindow = Math.floor(Date.now() / marketsWindow)
    if (provider.markets.length > 0 && Math.floor(provider.marketsLoadedAt / marketsWindow) === currentWindow)
        return
    const errors = []
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (attempt > 1 && Date.now() >= deadlineAt)
            break
        try {
            await provider.loadMarkets(timeout)
            return
        } catch (error) {
            errors.push(error.message)
            if (!(error instanceof RequestError) || !error.retryable)
                break
            if (attempt < maxAttempts)
                await sleep(retryDelay * attempt)
        }
    }
    console.warn(`Failed to load markets for ${provider.name}: ${errors.join(', ')}`)
}

/**
 * Fills `slots` (one per pair, in pair order) as each pair settles, so a caller that stops waiting at the deadline keeps
 * every pair that has answered. A pair settles when the last of its markets has answered and, for a market priced in
 * USDT or USDC, the markets of that coin's rate route too; each market is converted to dollars then, before the pair's
 * markets are merged. The requests go out in lanes: one per gateway route (`batchSize` of them on the direct route when
 * no gateway is configured), each sending one request at a time, first through its own route, and starting it at least
 * `batchDelay` after the route's previous start. The rate markets head the queue, and a lane waits for its asset
 * requests only, so a slow rate request holds back nothing that does not need it. A lane whose route is broken for the
 * exchange moves to the first configured route that is not broken and has no lane, or stops when there is none; when
 * every configured route is broken, the requests no lane took fail without being sent. With `batchSize` 0 or less,
 * every request starts at once. A rate market is asked for the
 * candles that fit into the `rateLookback` minutes before `timestamp` as well, in the same request, so a minute without
 * a trade can take the most recent rate. A market is requested once, also when two requested pairs resolve to it or
 * when it is both a rate market and an asset's market; the asset then reports only its `count` candles from
 * `timestamp`. A rate market is also asked once whether it is tradable, when its candles are first requested; it has
 * answered only once both requests have. A route with a market that is not tradable gives no rate for this fetch, so
 * the markets it converts are reported as fetched, as with no rate market. No lane starts a request after the deadline.
 * @param {PriceProviderBase} provider - provider to fetch from
 * @param {Pair[]} pairs - pairs to fetch
 * @param {number} timestamp - first candle timestamp in seconds
 * @param {number} timeframe - timeframe in minutes
 * @param {number} count - number of candles
 * @param {{batchSize: number, batchDelay: number, timeout: number, marketMode: string, conversionSteps: number}} options -
 * the lane count, minimum milliseconds between two starts on one route, request timeout in milliseconds, market mode,
 * conversion steps (0, 1 or 2; nothing is converted when it is missing)
 * @param {Array<TradeData[]>} slots - receives the trades data of each pair
 * @param {number} deadlineAt - epoch milliseconds after which no new work starts
 * @param {{routes: Map, candles: Map, status: Map}} [conversion] - receives `routes`, the route of each coin a selected
 * market is priced in (`Route`, or null when the exchange has none), by coin, empty with steps 0; `candles`, the candles
 * of each rate market that has answered (`TradeData[]`, or null when its request failed), by symbol, the earlier candles
 * included; and `status`, by symbol, whether each rate market is tradable: true or false, or undefined when there was
 * no answer; set before the market's candles
 * @returns {Promise<boolean>} false if the provider failed as a whole
 */
async function getProviderTradesData(provider, pairs, timestamp, timeframe, count, options, slots, deadlineAt, conversion = {}) {
    const {batchSize, batchDelay, timeout, marketMode, conversionSteps} = options
    //the candles a market is asked for: an asset market the candles asked for, a rate market the candles that fit into
    //the look-back before them as well. none without a timeframe above 0, so the window is never endless or negative
    const lookbackCandles = timeframe > 0 ? Math.floor(rateLookback / timeframe) : 0
    const assetWindow = {from: timestamp, count}
    const rateWindow = {from: timestamp - lookbackCandles * timeframe * 60, count: count + lookbackCandles}
    //all three exist even when the provider fails as a whole
    const routes = conversion.routes = new Map()
    conversion.candles = new Map()
    conversion.status = new Map()
    //defence in depth: every callee swallows its own failures today, so this cannot fire unless a future provider throws synchronously
    try {
        await ensureMarketLoaded(provider, timeout, deadlineAt)
        const requests = getMarketRequests(provider, pairs, marketMode)
        //the route of each coin a selected market is priced in
        if (conversionSteps > 0) {
            for (const {market} of requests) {
                if (market && stablecoins.includes(market.quote) && !routes.has(market.quote))
                    routes.set(market.quote, getRoute(provider, market.quote, conversionSteps))
            }
        }
        //one fetch per market symbol; the markets of the routes head the queue
        const fetches = new Map()
        //a symbol is a safe key: getMarkets prices USDT and USDC against USD only and every provider lists both as quote
        //currencies, so a market shared by a rate leg and an asset is read the same way round for both, and getTradesData
        //takes the orientation from the market, not the pair. a provider without one of them could select the cross
        //market the other way round, and would need the orientation in the key
        const enqueue = (pair, market, rate) => {
            if (fetches.has(market.symbol))
                return
            //claimed: sent, or answered without a request; candles and status stay undefined until the item is resolved
            const item = {
                pair, market, rate, window: rate ? rateWindow : assetWindow, claimed: false, candles: undefined, status: undefined
            }
            //each item is resolved exactly once: by its request, as failed without one, or as unsent once the lanes have
            //ended; pairsSettled finishes only because of that. a rate market's status is stored before it resolves
            item.promise = new Promise(resolve => {
                item.resolve = (candles, status) => {
                    if (rate) {
                        item.status = status
                        conversion.status.set(market.symbol, status)
                    }
                    item.candles = candles
                    if (rate && candles !== undefined)
                        conversion.candles.set(market.symbol, candles)
                    resolve(candles)
                }
            })
            fetches.set(market.symbol, item)
        }
        //legs first: every rate leg is queued ahead of the markets it converts, so a converted market never starts before
        //its legs. queued after them, a leg cut off by the deadline would blank those pairs instead of leaving them out
        for (const route of routes.values()) {
            for (const leg of route ?? []) {
                enqueue(leg.pair, leg.market, true)
            }
        }
        for (const {pair, market} of requests) {
            if (market)
                enqueue(pair, market, false)
        }
        const routeOf = market => routes.get(market.quote) //undefined: nothing to convert; null: no rate market
        //true when a market of the route is not tradable; a market's status is known once it has answered
        const notTradable = route => route.some(leg => fetches.get(leg.market.symbol).status === false)
        //a market's candles once its own answer and the answers of its route are in; undefined when it was never requested
        const settleRequest = async ({pair, market}) => {
            if (!market) //no request: zero candles, or identity candles for a pair of an asset with itself
                return fetchMarketTradesData(provider, pair, null, timestamp, timeframe, count, timeout, deadlineAt)
            const item = fetches.get(market.symbol)
            let candles = await item.promise
            //a pair whose own market is a rate market reports the candles asked for only: the merge reads them by position
            if (item.rate && candles)
                candles = candles.filter(candle => candle.ts >= timestamp)
            const route = routeOf(market)
            if (candles === undefined || route === undefined)
                return candles
            const routeCandles = route && await Promise.all(route.map(leg => fetches.get(leg.market.symbol).promise))
            //every market of the route has answered, its status included. one that is not tradable leaves the coin without
            //a rate market for this fetch: the candles are reported as fetched in every minute, as with no rate market
            return convertCandles(candles, routeCandles && !notTradable(route) ? routeCandles : null)
        }
        //a pair without a market is answered here without a request, so it takes no start slot
        const pairsDone = pairs.map(async (_, pairIndex) => {
            const results = await Promise.all(requests.filter(request => request.pairIndex === pairIndex).map(settleRequest))
            if (results.some(result => result === undefined)) //still running at the deadline: the slot stays empty
                return
            slots[pairIndex] = mergeMarketsTradesData(provider, results, timestamp, timeframe, count)
        })
        //awaited once the lanes have ended; until then a failure must reach the catch below, not go unhandled
        const pairsSettled = Promise.all(pairsDone)
        pairsSettled.catch(() => {})
        const start = item => {
            item.claimed = true
            //a rate market is asked once per fetch whether it is tradable, together with its candles: the same timeout, no
            //retry and no start slot of its own. the promise never rejects
            const status = item.rate ? getMarketStatus(provider, item.market.symbol, timeout) : undefined
            //the item resolves once both requests have answered, whichever answers first
            const answer = candles => Promise.resolve(status).then(tradable => item.resolve(candles, tradable))
            //fetchMarketTradesData rejects only when a provider rejects with something that is not an error; the market then
            //counts as failed
            fetchMarketTradesData(provider, item.pair, item.market, item.window.from, timeframe, item.window.count, timeout, deadlineAt)
                .then(answer, error => {
                    answer(null)
                    console.warn(`Failed to get data for ${item.pair.name} (${item.market.symbol}) from ${provider.name}: ${failureReason(error)}`)
                })
        }
        //a rate request that has already failed as a whole blanks what it converts, so those markets are not requested.
        //known only once every market of the route has answered, its status included: a route with a market that is not
        //tradable gives no rate, so the markets it converts are requested and reported as fetched
        const routeFailed = item => {
            const route = item.rate ? null : routeOf(item.market)
            if (!route)
                return false
            const legs = route.map(leg => fetches.get(leg.market.symbol))
            return legs.every(leg => leg.candles !== undefined) && legs.some(leg => leg.candles === null) && !notTradable(route)
        }
        //answers such markets as failed, without a request, and returns the rest
        const withoutFailedRoutes = items => items.filter(item => {
            if (!routeFailed(item))
                return true
            item.claimed = true
            item.resolve(null)
            return false
        })
        const queue = [...fetches.values()]
        //what a lane may take next, in queue order; a market whose rate has failed is answered here, without a request
        const takeable = () => withoutFailedRoutes(queue.filter(item => !item.claimed))
        //the routes found broken in this fetch; the next fetch starts with none
        const fetchRoutes = createFetchRoutes()
        const isBroken = route => isRouteBroken(fetchRoutes, route)
        const laneCount = getLaneCount(batchSize)
        const configuredRoutes = PriceProviderBase.getConfiguredRoutes()
        const laneRoutes = getLaneRoutes(configuredRoutes, laneCount, queue.length)
        //without gateways the direct route is never broken, so a lane never moves, and each lane paces its own starts
        const noGateways = hasNoGateways(configuredRoutes)
        //the number of lanes on each route
        const lanesOn = new Map()
        const hold = (route, lanes) => lanesOn.set(route, (lanesOn.get(route) ?? 0) + lanes)
        laneRoutes.forEach(route => hold(route, 1))
        //the first configured route, in config order, that is not broken and has no lane; -1 when there is none
        const freeRoute = () => configuredRoutes.findIndex(route => !(lanesOn.get(route) > 0) && !isBroken(route))
        //lanes waiting for a start slot. a lane takes a slot only for a request no waiting lane will take, so it does not
        //hold a route's slot for nothing; it waits instead until a waiting lane has its slot, then looks again
        let waiting = 0
        let idle = null
        const waitIdle = () => {
            if (!idle) {
                let wake
                const promise = new Promise(resolve => {
                    wake = resolve
                })
                idle = {promise, wake}
            }
            return idle.promise
        }
        const wakeIdle = () => {
            const woken = idle
            idle = null
            woken?.wake()
        }
        //a lane sends one request at a time, first through its own route. when its route is broken for the exchange, it
        //moves to the first free route in config order, whose pacing it then follows, so two lanes still never share a
        //route. it ends when nothing is left, at the deadline, or when its route is broken and no route is free
        const runLane = async (firstRoute, laneIndex) => {
            let route = firstRoute
            //false when the route is broken and the lane has nowhere to go
            const onWorkingRoute = () => {
                if (!isBroken(route))
                    return true
                const free = freeRoute()
                if (free === -1)
                    return false
                hold(route, -1)
                route = configuredRoutes[free]
                hold(route, 1)
                return true
            }
            for (;;) {
                if (Date.now() >= deadlineAt)
                    return 'deadline'
                if (!onWorkingRoute())
                    return 'broken'
                const left = takeable().length
                if (left === 0)
                    return 'done'
                if (left <= waiting) {
                    await waitIdle()
                    continue
                }
                if (laneCount > 0) {
                    waiting++
                    await waitForLaneSlot(provider, noGateways ? directLaneSlot(laneIndex) : route, batchDelay)
                    waiting--
                    wakeIdle()
                    //checked after the wait as well: it can itself run past the deadline, and the route can break during
                    //it; a lane that moves waits again, for its new route's slot
                    if (Date.now() >= deadlineAt)
                        return 'deadline'
                    if (isBroken(route)) {
                        if (!onWorkingRoute())
                            return 'broken'
                        continue
                    }
                }
                //looked at again after the wait: a rate request may have failed during it
                const [item] = takeable()
                if (!item)
                    return 'done'
                //the request and its retries try the lane's route first
                runOnRoute(fetchRoutes, route, () => start(item))
                //a lane waits for its asset request only, so a slow rate request holds back nothing that does not need it
                if (!item.rate)
                    await item.promise
            }
        }
        await Promise.all(laneRoutes.map(runLane))
        const unsent = queue.filter(item => !item.claimed)
        //every configured route is broken for the exchange: what no lane took fails as a request that failed, and is not
        //sent. otherwise a lane still had a route, and what it did not take was cut off by the deadline
        if (unsent.length > 0 && configuredRoutes.every(isBroken)) {
            console.warn({msg: 'Every gateway failed for the exchange; requests not sent', exchange: provider.name, requests: unsent.length})
            for (const item of unsent) {
                item.claimed = true
                item.resolve(null)
            }
        }
        for (const item of queue) {
            if (!item.claimed) //the deadline came first
                item.resolve(undefined)
        }
        await pairsSettled
    } catch (error) {
        console.error(`Error fetching data from ${provider.name}: ${error.message}`)
        return false
    }
    return true
}

/**
 * Writes one line per minute with the rate each exchange used for each coin, or why it had none. For reading only.
 * Reads the exchanges' state as it is, so it must run in the same synchronous step as the matrix is built from.
 * A coin that is blank or whose rate market is not tradable makes the line a warning.
 * @param {Array<{provider: PriceProviderBase, conversion: {routes: Map, candles: Map, status: Map}, failed: boolean}>} providersData - the exchanges after the wait
 * @param {number} from - first candle timestamp in seconds
 * @param {number} period - timeframe in minutes
 * @param {number} count - number of candles
 * @returns {void}
 */
function logConversion(providersData, from, period, count) {
    for (let i = 0; i < count; i++) {
        //the line is for reading only: a failure of one minute's line costs neither the other lines nor the fetched data
        try {
            const ts = from + i * period * 60
            const rates = {}
            let warning = false
            for (const {provider, conversion, failed} of providersData) {
                if (failed || conversion.routes.size === 0)
                    continue
                const coins = {}
                for (const [coin, route] of conversion.routes) {
                    const {outcome, text} = describeRate(route, conversion.candles, ts, rateLookback, conversion.status)
                    coins[coin] = text
                    if (outcome === 'blank' || outcome === 'not tradable')
                        warning = true
                }
                rates[provider.name] = coins
            }
            if (Object.keys(rates).length > 0)
                console[warning ? 'warn' : 'info']({msg: 'Dollar conversion', ts, rates})
        } catch (error) {
            console.warn(`Dollar conversion line failed: ${failureReason(error)}`)
        }
    }
}

class ExchangesPriceProvider {
    /**
     * Gets aggregated prices from multiple providers
     * @param {{assets: string[], baseAsset: string, from: number, period: number, count: number, options: [FetchOptions]}} options - fetch options
     * @returns {Promise<AggregatedTradeData>}
     */
    async getPriceData({assets, baseAsset, from, period, count, options = {}}) {
        if (assets.length === 0)
            return []
        const pairs = getPairs(assets, baseAsset)
        //a positive whole number of minutes, given as a number of seconds: 0, a negative value, NaN or a string is refused
        if (!Number.isInteger(period) || period <= 0 || period % 60 !== 0) {
            throw new Error('Timeframe should be a positive whole number of minutes')
        }
        period = period / 60
        if (period > 60) {
            throw new Error('Timeframe should be less than or equal to 60 minutes')
        }

        const settings = {...defaultFetchOptions, ...options}
        const {
            batchSize,
            sources,
            batchDelay,
            timeout,
            deadline,
            marketMode = defaultFetchOptions.marketMode,
            conversionSteps = defaultFetchOptions.conversionSteps
        } = settings
        if (!marketModes.includes(marketMode))
            throw new Error(`Unknown market mode: ${marketMode}`)
        if (!conversionStepValues.includes(conversionSteps))
            throw new Error(`Unknown conversion steps: ${conversionSteps}`)
        const fetchTime = deadline > 0 ? deadline : fetchDeadline //a missing or invalid value must not end the fetch at once
        const deadlineAt = Date.now() + fetchTime

        const fetchOptions = {batchSize, batchDelay, timeout, marketMode, conversionSteps}
        const providersData = getSupportedProviders(sources).map(provider => {
            //conversion: the rate routes and rate candles of this provider, filled by getProviderTradesData
            const providerData = {provider, slots: new Array(pairs.length), conversion: {}, failed: false}
            const {slots, conversion} = providerData
            providerData.done = getProviderTradesData(provider, pairs, from, period, count, fetchOptions, slots, deadlineAt, conversion)
                .then(ok => {
                    providerData.failed = !ok
                })
            return providerData
        })
        await settleBefore(Promise.all(providersData.map(p => p.done)), deadlineAt)
        //nothing awaits from here on: the line shows the state the matrix is built from
        logConversion(providersData, from, period, count)
        //dense matrix: every timestamp has assets.length slots even when a pair or a provider produced nothing
        const tradesData = Array.from({length: count}, () => pairs.map(() => []))
        for (const {provider, slots, failed} of providersData) {
            //defence in depth: getProviderTradesData cannot fail today (see the comment on its try)
            if (failed)
                continue
            let ignored = 0
            for (let assetIndex = 0; assetIndex < pairs.length; assetIndex++) {
                let assetTradeData = slots[assetIndex]
                if (!assetTradeData) { //still running at the deadline: same placeholders as a failed request
                    ignored++
                    assetTradeData = emptyCandles(provider, from, period, count)
                }
                for (let timestampIndex = 0; timestampIndex < count; timestampIndex++) {
                    const trade = assetTradeData[timestampIndex]
                    if (trade)
                        tradesData[timestampIndex][assetIndex].push(trade)
                }
            }
            if (ignored > 0)
                console.warn(`${ignored} of ${pairs.length} pairs from ${provider.name} did not answer within ${fetchTime} ms and were left out`)
        }
        return tradesData
    }

    /**
     * @param {object} gatewayOptions - gateway configuration
     * @param {string} gatewayValidationKey - key sent in the x-gateway-validation header to the gateways that are not on
     * the signing list
     * @param {boolean} [useCurrentProvider] - reuse the currently configured provider instead of creating a new one
     * @param {{key: string, urls: string[]}} [signing] - the gateways that get signed requests, named as in
     * `gatewayOptions`, and the key their requests are signed with; the key is never sent, and their answers are used
     * only when signed with it. Needs gateways 1.1.0 or later. Every other gateway gets `gatewayValidationKey` as before
     * @returns {boolean} whether it took a signing list
     */
    setGateway(gatewayOptions, gatewayValidationKey, useCurrentProvider = false, signing = null) {
        return PriceProviderBase.setGateway(gatewayOptions, gatewayValidationKey, useCurrentProvider, signing)
    }
}

//exposed for tests
ExchangesPriceProvider.fetchMarketTradesData = fetchMarketTradesData
ExchangesPriceProvider.mergeMarketsTradesData = mergeMarketsTradesData
ExchangesPriceProvider.ensureMarketLoaded = ensureMarketLoaded
ExchangesPriceProvider.providers = supportedProviders

module.exports = ExchangesPriceProvider