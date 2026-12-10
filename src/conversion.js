const TradeData = require('./models/trade-data')
const Asset = require('./models/asset')
const Pair = require('./models/pair')

const stablecoins = ['USDT', 'USDC']

const rateLookback = 15 //minutes a rate may be old

/**
 * @typedef {Array<TradeData[]|null|undefined>} RouteCandles - the candles of a route's markets, in route order: [R] for
 * a direct rate, [X, R] for a rate in two steps. An entry is null when its request failed and undefined when it has
 * not answered.
 */

/**
 * @param {any} lookback - minutes back an earlier rate may be taken from
 * @return {void}
 * @throws {Error} when it is not a whole number of minutes from 0 upward
 */
function checkLookback(lookback) {
    if (!Number.isInteger(lookback) || lookback < 0)
        throw new Error('lookback should be a whole number of minutes')
}

/**
 * @param {TradeData[]} candles - the route candles of one minute, one per market
 * @return {boolean} true when every market of the route traded in that minute: both sides of each candle above zero
 */
function traded(candles) {
    return candles.every(c => c.volume > 0n && c.quoteVolume > 0n)
}

/**
 * @param {TradeData[]} candles - the route candles of one minute, one per market, every one of them traded
 * @return {{numerator: bigint, denominator: bigint}} the product of their dollar amounts and of their coin amounts
 */
function multiply(candles) {
    let numerator = 1n
    let denominator = 1n
    for (const c of candles) {
        numerator *= c.volume
        denominator *= c.quoteVolume
    }
    return {numerator, denominator}
}

/**
 * Find the rate of one minute: the product of the route candles' dollar amounts over the product of their coin amounts.
 * When a market of the route had no trade in the minute, the latest earlier minute no more than `lookback` minutes back
 * in which every market of the route has a confirmed candle with a trade gives the rate.
 * @param {RouteCandles|null} routeCandles - null when the exchange has no route for the coin
 * @param {number} ts - the minute, in seconds
 * @param {number} [lookback] - minutes back an earlier rate may be taken from; 0: the minute's own rate only
 * @return {Object} {outcome: 'rate', numerator, denominator, age} or {outcome: 'no rate market'|'no trade'|'blank'};
 * `age` is the minutes between the candle the rate came from and `ts` (0: the minute's own)
 * @throws {Error} when `lookback` is not a whole number of minutes from 0 upward
 */
function getRate(routeCandles, ts, lookback = rateLookback) {
    checkLookback(lookback)
    if (!routeCandles)
        return {outcome: 'no rate market'}
    const minute = []
    for (const candles of routeCandles) {
        const found = candles ? candles.find(c => c.ts === ts) : undefined
        if (!found || !found.completed)
            return {outcome: 'blank'}
        minute.push(found)
    }
    if (traded(minute))
        return {outcome: 'rate', ...multiply(minute), age: 0}
    //the earlier minutes the first market has a candle for, latest first; a new list, the candles stay as they are
    const oldest = ts - lookback * 60
    const earlier = routeCandles[0]
        .map(c => c.ts)
        .filter(candidate => candidate >= oldest && candidate < ts)
        .sort((a, b) => b - a)
    for (const candidate of earlier) {
        //one minute for every market of the route, never one minute per market
        const earlierMinute = routeCandles.map(candles => candles.find(c => c.ts === candidate))
        if (earlierMinute.every(c => c && c.completed) && traded(earlierMinute))
            return {outcome: 'rate', ...multiply(earlierMinute), age: (ts - candidate) / 60}
    }
    return {outcome: 'no trade'}
}

/**
 * Convert the dollar amounts of a market's candles with the rate of the coin the market is priced in
 * @param {TradeData[]|null} candles - one market's candles, as fetchMarketTradesData returns them
 * @param {RouteCandles|null} routeCandles - the candles of the route of the coin the market is priced in
 * @param {number} [lookback] - minutes back an earlier rate may be taken from; see getRate
 * @return {TradeData[]|null} the candles to report
 * @throws {Error} when `lookback` is not a whole number of minutes from 0 upward
 */
function convertCandles(candles, routeCandles, lookback = rateLookback) {
    checkLookback(lookback)
    if (!candles || !routeCandles)
        return candles
    return candles.map(candle => {
        const rate = getRate(routeCandles, candle.ts, lookback)
        switch (rate.outcome) {
            case 'rate':
                return new TradeData({
                    ts: candle.ts,
                    volume: candle.volume * rate.numerator / rate.denominator,
                    quoteVolume: candle.quoteVolume,
                    inversed: false,
                    source: candle.source,
                    completed: candle.completed
                })
            case 'blank':
                return new TradeData({ts: candle.ts, volume: 0n, quoteVolume: 0n, inversed: false, source: candle.source, completed: true})
            default:
                return candle
        }
    })
}

/**
 * Write a rate with 7 decimals, rounded down
 * @param {bigint} numerator - the rate's dollars
 * @param {bigint} denominator - the rate's coins
 * @return {string} the rate; for the log only
 */
function formatRate(numerator, denominator) {
    const scaled = numerator * 10000000n / denominator
    return `${scaled / 10000000n}.${(scaled % 10000000n).toString().padStart(7, '0')}`
}

/**
 * @typedef {Array<{pair: Pair, market: Market}>} Route - [R] for a direct rate, [X, R] for a rate in two steps.
 * R is the coin's own market against dollars, read as the pair USD/coin. X is the market between the two coins, read
 * as the pair (other coin)/(this coin).
 */

/**
 * Find the markets that give a coin's rate on one exchange; depends on the exchange's market list only
 * @param {PriceProviderBase} provider - provider with a loaded market list
 * @param {string} coin - 'USDT' or 'USDC'
 * @param {number} steps - exactly 1 or 2; any other value gives no route
 * @return {Route|null} null when the exchange has no route, or when `steps` is not 1 or 2
 */
function getRoute(provider, coin, steps) {
    if (steps !== 1 && steps !== 2)
        return null
    const usd = new Asset('USD')
    const own = new Pair(usd, new Asset(coin))
    const direct = provider.getSymbolInfo(own)
    if (direct)
        return [{pair: own, market: direct}]
    if (steps !== 2)
        return null
    const other = stablecoins.find(name => name !== coin)
    const cross = new Pair(new Asset(other), new Asset(coin))
    const otherOwn = new Pair(usd, new Asset(other))
    const crossMarket = provider.getSymbolInfo(cross)
    const otherMarket = provider.getSymbolInfo(otherOwn)
    if (!crossMarket || !otherMarket)
        return null
    return [{pair: cross, market: crossMarket}, {pair: otherOwn, market: otherMarket}]
}

/**
 * What the log says for one coin on one exchange in one minute
 * @param {Route|null} route - the coin's route, null when the exchange has none
 * @param {Map<string, TradeData[]|null>} candles - the route markets that have answered, by symbol
 * @param {number} ts - the minute, in seconds
 * @param {number} [lookback] - minutes back an earlier rate may be taken from; see getRate
 * @param {Map<string, boolean|undefined>} [status] - whether each route market is tradable, by symbol; undefined when
 * the exchange did not answer
 * @return {{outcome: string, text: string}} 'not tradable' with the route markets that are not tradable, in route
 * order; otherwise the outcome of getRate and its text, with the age of a rate that is not the minute's own; for the
 * log only
 * @throws {Error} when `lookback` is not a whole number of minutes from 0 upward
 */
function describeRate(route, candles, ts, lookback = rateLookback, status = new Map()) {
    checkLookback(lookback)
    const closed = route ? route.map(leg => leg.market.symbol).filter(symbol => status.get(symbol) === false) : []
    if (closed.length > 0)
        return {outcome: 'not tradable', text: `not tradable (${closed.join(', ')})`}
    const rate = getRate(route && route.map(leg => candles.get(leg.market.symbol)), ts, lookback)
    const symbols = route ? route.map(leg => leg.market.symbol).join(', ') : ''
    const age = rate.age > 0 ? `, ${rate.age} min old` : ''
    const text = rate.outcome === 'rate' ? `${formatRate(rate.numerator, rate.denominator)} (${symbols}${age})` :
        rate.outcome === 'no rate market' ? rate.outcome : `${rate.outcome} (${symbols})`
    return {outcome: rate.outcome, text}
}

module.exports = {getRate, convertCandles, formatRate, getRoute, describeRate, stablecoins, rateLookback}
