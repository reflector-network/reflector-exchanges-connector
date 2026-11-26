/*eslint-disable no-undef */
const ExchangesPriceProvider = require('../src')

//timestamp of the first candle every stubbed call asks for, in seconds
const start = 1700000000

/**
 * Answers the provider's requests from a table instead of the network and records them.
 * @param {string} name - provider name
 * @param {string[]} markets - market list the exchange reports
 * @param {Function} answer - response payload for a market symbol; may throw
 * @returns {{provider: PriceProviderBase, requested: string[], startedAt: number[], maxInFlight: Function}}
 */
function stubExchange(name, markets, answer) {
    const [provider] = ExchangesPriceProvider.providers.filter(p => p.name === name)
    provider.markets = [] //forces a reload through the stub, which also drops markets resolved by an earlier test
    jest.spyOn(provider, '__loadMarkets').mockResolvedValue(markets)
    const requested = []
    const startedAt = []
    let inFlight = 0
    let maxInFlight = 0
    jest.spyOn(provider, '__makeRequest').mockImplementation(async url => {
        const params = new URL(url).searchParams
        const symbol = params.get('symbol') ?? params.get('instId')
        requested.push(symbol)
        startedAt.push(Date.now())
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        try {
            await new Promise(resolve => setTimeout(resolve, 5))
            return {data: answer(symbol)}
        } finally {
            inFlight--
        }
    })
    return {provider, requested, startedAt, maxInFlight: () => maxInFlight}
}

/**
 * @param {string[]} assets - asset names
 * @param {object} options - fetch options
 * @returns {Promise<AggregatedTradeData>} two one-minute slots from `start`, priced in USD
 */
function getPriceData(assets, options) {
    return new ExchangesPriceProvider().getPriceData({assets, baseAsset: 'USD', from: start, period: 60, count: 2, options: {batchSize: 0, batchDelay: 0, timeout: 100, ...options}})
}

module.exports = {start, stubExchange, getPriceData}
