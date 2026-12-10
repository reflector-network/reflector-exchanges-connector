/*eslint-disable no-undef */
const RequestError = require('../src/providers/request-error')

const classes = {
    binance: require('../src/providers/binance-price-provider'),
    bitget: require('../src/providers/bitget-price-provider'),
    bybit: require('../src/providers/bybit-price-provider'),
    coinbase: require('../src/providers/coinbase-price-provider'),
    kraken: require('../src/providers/kraken-price-provider'),
    okx: require('../src/providers/okx-price-provider'),
    bitstamp: require('../src/providers/bitstamp-price-provider'),
    cryptocom: require('../src/providers/cryptocom-price-provider'),
    whitebit: require('../src/providers/whitebit-price-provider')
}
const http = status => new RequestError('exchange', {status})

/**
 * @param {string} name - provider name
 * @param {any} answer - payload to answer with; an Error is the request's failure
 * @returns {PriceProviderBase} a provider whose requests are answered from here
 */
function answering(name, answer) {
    const provider = new classes[name]()
    provider.__makeRequest = jest.fn(() => (answer instanceof Error ? Promise.reject(answer) : Promise.resolve({data: answer})))
    return provider
}

//name, symbol, url, tradable, not tradable, the answer for a market it does not have, no answer
const cases = [
    ['binance', 'USDTUSD', 'https://api.binance.com/api/v3/exchangeInfo?symbol=USDTUSD&showPermissionSets=false',
        {symbols: [{symbol: 'USDTUSD', status: 'TRADING'}]},
        {symbols: [{symbol: 'USDTUSD', status: 'BREAK'}]},
        http(400),
        http(500)],
    ['bitget', 'USDTUSD', 'https://api.bitget.com/api/v2/spot/public/symbols?symbol=USDTUSD',
        {code: '00000', msg: 'success', data: [{symbol: 'USDTUSD', status: 'online'}]},
        {code: '00000', msg: 'success', data: [{symbol: 'USDTUSD', status: 'halt'}]},
        http(400),
        {code: '40001', msg: 'error', data: null}],
    ['bybit', 'USDTUSD', 'https://api.bybit.com/v5/market/instruments-info?category=spot&symbol=USDTUSD',
        {retCode: 0, retMsg: 'OK', result: {category: 'spot', list: [{symbol: 'USDTUSD', status: 'Trading'}]}},
        {retCode: 0, retMsg: 'OK', result: {category: 'spot', list: [{symbol: 'USDTUSD', status: 'Closed'}]}},
        {retCode: 0, retMsg: 'OK', result: {category: 'spot', list: []}},
        {retCode: 10001, retMsg: 'params error', result: {}}],
    ['coinbase', 'USDT-USD', 'https://api.exchange.coinbase.com/products/USDT-USD',
        {id: 'USDT-USD', status: 'online', trading_disabled: false},
        {id: 'USDT-USD', status: 'delisted', trading_disabled: true},
        http(404),
        http(500)],
    ['kraken', 'USDTUSD', 'https://api.kraken.com/0/public/AssetPairs?pair=USDTUSD',
        {error: [], result: {USDTZUSD: {altname: 'USDTUSD', status: 'online'}}},
        {error: [], result: {USDTZUSD: {altname: 'USDTUSD', status: 'cancel_only'}}},
        {error: ['EQuery:Unknown asset pair']},
        {error: ['EGeneral:Internal error']}],
    ['okx', 'USDT-USD', 'https://www.okx.com/api/v5/public/instruments?instType=SPOT&instId=USDT-USD',
        {code: '0', msg: '', data: [{instId: 'USDT-USD', state: 'live'}]},
        {code: '0', msg: '', data: [{instId: 'USDT-USD', state: 'suspend'}]},
        {code: '51001', msg: 'Instrument ID, Instrument ID code, or Spread ID doesn\'t exist.', data: []},
        {code: '50011', msg: 'Too Many Requests', data: []}]
]

describe.each(cases)('%s is asked about one market', (name, symbol, url, tradable, closed, unknown, failure) => {
    test('1. tradable: true, from one request for that market', async () => {
        const provider = answering(name, tradable)
        await expect(provider.isMarketTradable(symbol, 100)).resolves.toBe(true)
        expect(provider.__makeRequest.mock.calls).toEqual([[url, {timeout: 100}]])
    })
    test('2. another status: false', async () => {
        await expect(answering(name, closed).isMarketTradable(symbol, 100)).resolves.toBe(false)
    })
    test('3. a market the exchange does not have: false', async () => {
        await expect(answering(name, unknown).isMarketTradable(symbol, 100)).resolves.toBe(false)
    })
    test('4. no answer: rejects', async () => {
        await expect(answering(name, failure).isMarketTradable(symbol, 100)).rejects.toThrow()
        await expect(answering(name, http(429)).isMarketTradable(symbol, 100)).rejects.toThrow()
        await expect(answering(name, new RequestError('exchange', {code: 'ECONNABORTED'})).isMarketTradable(symbol, 100)).rejects.toThrow()
    })
})

test('5. an answer about another market is false', async () => {
    await expect(answering('binance', {symbols: [{symbol: 'USDCUSD', status: 'TRADING'}]}).isMarketTradable('USDTUSD', 100)).resolves.toBe(false)
})

//a body that cannot be read as the answer is no answer, also with HTTP 200
const unreadableSymbols = {coinbase: 'USDT-USD', binance: 'USDTUSD'}
test.each([
    ['coinbase', ''],
    ['coinbase', null],
    ['coinbase', []],
    ['coinbase', {}],
    ['coinbase', '<html>'],
    ['coinbase', {id: 'USDT-USD'}],
    ['binance', []],
    ['binance', [{symbol: 'USDTUSD', status: 'TRADING'}]],
    ['binance', null],
    ['binance', '']
])('5a. %s: an unreadable answer %p rejects', async (name, body) => {
    await expect(answering(name, body).isMarketTradable(unreadableSymbols[name], 100)).rejects.toThrow()
})

describe.each(['bitstamp', 'cryptocom', 'whitebit'])('%s can only be asked for its whole list', name => {
    test('6. the list answers and the provider\'s own list stays as it is', async () => {
        const provider = new classes[name]()
        Object.assign(provider, {markets: ['OLD'], marketsLoadedAt: 5, cachedMarkets: {x: []}})
        jest.spyOn(provider, '__loadMarkets').mockResolvedValue(['USDT_USD', 'BTC_USDT'])
        await expect(provider.isMarketTradable('USDT_USD', 100)).resolves.toBe(true)
        await expect(provider.isMarketTradable('ETH_USD', 100)).resolves.toBe(false)
        expect(provider.__loadMarkets).toHaveBeenCalledWith(100)
        expect([provider.markets, provider.marketsLoadedAt, provider.cachedMarkets]).toEqual([['OLD'], 5, {x: []}])
        provider.__loadMarkets.mockRejectedValue(new Error('down'))
        await expect(provider.isMarketTradable('USDT_USD', 100)).rejects.toThrow('down')
    })
    test('6a. an empty list is no answer, and the provider\'s own list stays as it is', async () => {
        const provider = new classes[name]()
        Object.assign(provider, {markets: ['OLD'], marketsLoadedAt: 5, cachedMarkets: {x: []}})
        jest.spyOn(provider, '__loadMarkets').mockResolvedValue([])
        await expect(provider.isMarketTradable('USDT_USD', 100)).rejects.toThrow(name)
        //a list that is not an array is no answer either
        provider.__loadMarkets.mockResolvedValue('USDT_USD')
        await expect(provider.isMarketTradable('USDT_USD', 100)).rejects.toThrow(name)
        expect([provider.markets, provider.marketsLoadedAt, provider.cachedMarkets]).toEqual([['OLD'], 5, {x: []}])
    })
})
