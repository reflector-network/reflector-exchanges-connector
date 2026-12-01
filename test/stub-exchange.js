/*eslint-disable no-undef */
const ExchangesPriceProvider = require('../src')

//timestamp of the first candle every stubbed call asks for, in seconds
const start = 1700000000

/**
 * The first candle and the number of candles a klines request asks for. Binance sends the first candle as `startTime`;
 * OKX sends the candle before it as `before`, with the candle length in `bar`. Both send the number as `limit`.
 * @param {URLSearchParams} params - the request's query
 * @returns {{from: number, count: number}} `from` in seconds; undefined for another request format
 */
function requestWindow(params) {
    const count = Number(params.get('limit'))
    if (params.has('startTime'))
        return {from: Number(params.get('startTime')) / 1000, count}
    if (params.has('before')) {
        const bar = params.get('bar')
        const minutes = bar === '1h' ? 60 : parseInt(bar, 10)
        return {from: Number(params.get('before')) / 1000 + minutes * 60, count}
    }
    return {from: undefined, count}
}

/**
 * Answers the provider's requests from a table instead of the network and records them.
 * @param {string} name - provider name
 * @param {string[]} markets - market list the exchange reports
 * @param {Function} answer - response payload for a market symbol, or a promise of it; may throw or reject
 * @returns {{provider: PriceProviderBase, requested: string[], windows: Array<{symbol: string, from: number, count: number}>, startedAt: number[], maxInFlight: Function}}
 * `windows`: per request, in the order of `requested`, the symbol with the first candle (seconds) and the number of
 * candles asked for
 */
function stubExchange(name, markets, answer) {
    const [provider] = ExchangesPriceProvider.providers.filter(p => p.name === name)
    provider.markets = [] //forces a reload through the stub
    provider.cachedMarkets = {} //drops markets resolved by an earlier test, also when the stub's reload fails
    jest.spyOn(provider, '__loadMarkets').mockResolvedValue(markets)
    const requested = []
    const windows = []
    const startedAt = []
    let inFlight = 0
    let maxInFlight = 0
    jest.spyOn(provider, '__makeRequest').mockImplementation(async url => {
        const params = new URL(url).searchParams
        const symbol = params.get('symbol') ?? params.get('instId')
        requested.push(symbol)
        windows.push({symbol, ...requestWindow(params)})
        startedAt.push(Date.now())
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        try {
            await new Promise(resolve => setTimeout(resolve, 5))
            return {data: await answer(symbol)}
        } finally {
            inFlight--
        }
    })
    return {provider, requested, windows, startedAt, maxInFlight: () => maxInFlight}
}

/**
 * @param {string[]} assets - asset names
 * @param {object} options - fetch options
 * @returns {Promise<AggregatedTradeData>} two one-minute slots from `start`, priced in USD
 */
function getPriceData(assets, options) {
    return new ExchangesPriceProvider().getPriceData({assets, baseAsset: 'USD', from: start, period: 60, count: 2, options: {batchSize: 0, batchDelay: 0, timeout: 100, ...options}})
}

/**
 * Binance kline: open time in ms, volume at 5, quote volume at 7.
 * @param {number} ts - candle timestamp in seconds
 * @param {string} volume - asset volume
 * @param {string} quoteVolume - quote currency volume
 * @returns {any[]}
 */
function binanceKline(ts, volume, quoteVolume) {
    return [ts * 1000, '1', '1', '1', '1', volume, 0, quoteVolume]
}

/**
 * OKX kline: open time in ms, volume at 5, quote volume at 7, confirmation flag at 8.
 * @param {number} ts - candle timestamp in seconds
 * @param {string} volume - asset volume
 * @param {string} quoteVolume - quote currency volume
 * @param {boolean} confirmed - whether the candle is closed
 * @returns {any[]}
 */
function okxKline(ts, volume, quoteVolume, confirmed) {
    return [String(ts * 1000), '1', '1', '1', '1', volume, volume, quoteVolume, confirmed ? '1' : '0']
}

module.exports = {start, stubExchange, getPriceData, binanceKline, okxKline}
