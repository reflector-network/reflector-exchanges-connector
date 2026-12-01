const TradeData = require('./models/trade-data')
const Asset = require('./models/asset')
const Pair = require('./models/pair')

const stablecoins = ['USDT', 'USDC']

/**
 * @typedef {Array<TradeData[]|null|undefined>} RouteCandles - the candles of a route's markets, in route order: [R] for
 * a direct rate, [X, R] for a rate in two steps. An entry is null when its request failed and undefined when it has
 * not answered.
 */

/**
 * Find the rate of one minute: the product of the route candles' dollar amounts over the product of their coin amounts
 * @param {RouteCandles|null} routeCandles - null when the exchange has no route for the coin
 * @param {number} ts - the minute, in seconds
 * @return {Object} {outcome: 'rate', numerator, denominator} or {outcome: 'no rate market'|'no trade'|'blank'}
 */
function getRate(routeCandles, ts) {
    if (!routeCandles)
        return {outcome: 'no rate market'}
    const minute = []
    for (const candles of routeCandles) {
        const found = candles ? candles.find(c => c.ts === ts) : undefined
        if (!found || !found.completed)
            return {outcome: 'blank'}
        minute.push(found)
    }
    if (minute.some(c => c.volume === 0n || c.quoteVolume === 0n))
        return {outcome: 'no trade'}
    let numerator = 1n
    let denominator = 1n
    for (const c of minute) {
        numerator *= c.volume
        denominator *= c.quoteVolume
    }
    return {outcome: 'rate', numerator, denominator}
}

/**
 * Convert the dollar amounts of a market's candles with the rate of the coin the market is priced in
 * @param {TradeData[]|null} candles - one market's candles, as fetchMarketTradesData returns them
 * @param {RouteCandles|null} routeCandles - the candles of the route of the coin the market is priced in
 * @return {TradeData[]|null} the candles to report
 */
function convertCandles(candles, routeCandles) {
    if (!candles || !routeCandles)
        return candles
    return candles.map(candle => {
        const rate = getRate(routeCandles, candle.ts)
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
 * @return {{outcome: string, text: string}} the outcome of getRate and its text; for the log only
 */
function describeRate(route, candles, ts) {
    const rate = getRate(route && route.map(leg => candles.get(leg.market.symbol)), ts)
    const symbols = route ? route.map(leg => leg.market.symbol).join(', ') : ''
    const text = rate.outcome === 'rate' ? `${formatRate(rate.numerator, rate.denominator)} (${symbols})` :
        rate.outcome === 'no rate market' ? rate.outcome : `${rate.outcome} (${symbols})`
    return {outcome: rate.outcome, text}
}

module.exports = {getRate, convertCandles, formatRate, getRoute, describeRate, stablecoins}
