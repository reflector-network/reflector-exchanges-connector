const TradeData = require('./models/trade-data')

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

module.exports = {getRate, convertCandles, formatRate}
