/*eslint-disable no-undef */
const Asset = require('../src/models/asset')
const Pair = require('../src/models/pair')
const PriceProviderBase = require('../src/providers/price-provider-base')
const KucoinPriceProvider = require('../src/providers/kucoin-price-provider')
const ExchangesPriceProvider = require('../src')
const {start, stubExchange, getPriceData} = require('./stub-exchange')

const one = 10000000n //1 in TradeData's 7-decimal representation
const noCandles = {code: '200000', data: []}

/**
 * @param {AggregatedTradeData} matrix - result of getPriceData
 * @param {number} assetIndex - position of the asset in the request
 * @returns {Array<BigInt[]>} [volume, quoteVolume] of the single source, per minute
 */
function volumes(matrix, assetIndex) {
    return matrix.map(slot => [slot[assetIndex][0].volume, slot[assetIndex][0].quoteVolume])
}

describe('the exchanges that report their own dollar as 1', () => {
    test('are kucoin and gate, and no other', () => {
        const named = ExchangesPriceProvider.providers.filter(provider => provider.ownDollarIsOne).map(provider => provider.name)
        expect(named.sort()).toEqual(['gate', 'kucoin'])
    })
})

describe('a named exchange reports its own dollar as 1 when it lists no market for it against USD', () => {
    beforeEach(() => {
        jest.spyOn(console, 'debug').mockImplementation(() => {})
    })

    afterEach(() => {
        jest.restoreAllMocks()
    })

    test.each(['first', 'combine'])('USDT on kucoin is 1 and costs no request (%s mode)', async marketMode => {
        const {requested} = stubExchange('kucoin', ['BTC-USDT', 'USDT-USDC'], () => noCandles)
        const matrix = await getPriceData(['USDT', 'BTC'], {sources: ['kucoin'], marketMode})
        expect(requested).toEqual(['BTC-USDT'])
        expect(volumes(matrix, 0)).toEqual([[one, one], [one, one]])
        expect(matrix.map(slot => slot.map(assetTrades => assetTrades.length))).toEqual([[1, 1], [1, 1]])
        expect(matrix.every(slot => slot[0][0].source === 'kucoin' && slot[0][0].completed)).toBe(true)
    })

    test('a listed market against USD is read instead', async () => {
        const {requested} = stubExchange('kucoin', ['USDT-USD'], () => noCandles)
        const matrix = await getPriceData(['USDT'], {sources: ['kucoin']})
        expect(requested).toEqual(['USDT-USD'])
        expect(volumes(matrix, 0)).toEqual([[0n, 0n], [0n, 0n]])
    })

    test('an inverted market against USD counts as listed', async () => {
        const {requested} = stubExchange('kucoin', ['USD-USDT'], () => noCandles)
        await getPriceData(['USDT'], {sources: ['kucoin']})
        expect(requested).toEqual(['USD-USDT'])
    })

    test('another stablecoin on the same exchange has no price', async () => {
        const {requested} = stubExchange('kucoin', ['BTC-USDT', 'USDC-USDT'], () => noCandles)
        const matrix = await getPriceData(['USDC'], {sources: ['kucoin']})
        expect(requested).toEqual([])
        expect(volumes(matrix, 0)).toEqual([[0n, 0n], [0n, 0n]])
    })

    test('a market list that failed to load answers nothing', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {})
        const {provider} = stubExchange('kucoin', [], () => noCandles)
        provider.__loadMarkets.mockRejectedValue(new Error('down'))
        const matrix = await getPriceData(['USDT'], {sources: ['kucoin']})
        expect(volumes(matrix, 0)).toEqual([[0n, 0n], [0n, 0n]])
    })

    test('the pair with USD as the priced asset is 1 as well', async () => {
        const provider = new KucoinPriceProvider()
        provider.markets = ['BTC-USDT']
        const trades = await provider.getTradesData(new Pair(new Asset('USDT'), new Asset('USD')), start, 1, 2, 100)
        expect(trades.map(trade => [trade.volume, trade.quoteVolume])).toEqual([[one, one], [one, one]])
        expect(trades.map(trade => trade.ts)).toEqual([start, start + 60])
    })

    test('a pair without USD is never answered with 1', async () => {
        const provider = new KucoinPriceProvider()
        provider.markets = ['ETH-USDT']
        const trades = await provider.getTradesData(new Pair(new Asset('USDT'), new Asset('BTC')), start, 1, 2, 100)
        expect(trades.map(trade => trade.volume)).toEqual([0n, 0n])
    })
})

describe('an exchange that is not named never reports 1', () => {
    beforeEach(() => {
        jest.spyOn(console, 'debug').mockImplementation(() => {})
    })

    afterEach(() => {
        jest.restoreAllMocks()
    })

    test.each([
        ['binance', []],
        ['bybit', {retCode: 0, result: {list: []}}]
    ])('%s answers nothing for USDT when its market against USD is missing from the list', async (name, payload) => {
        const {requested} = stubExchange(name, ['BTCUSDT', 'USDCUSDT'], () => payload)
        const matrix = await getPriceData(['USDT'], {sources: [name]})
        expect(requested).toEqual([])
        expect(volumes(matrix, 0)).toEqual([[0n, 0n], [0n, 0n]])
    })

    test('an exchange whose first quote currency is USD is unaffected', async () => {
        const {requested} = stubExchange('kraken', ['XBTUSD'], () => ({error: [], result: {XBTUSD: [], last: 0}}))
        const matrix = await getPriceData(['USDT', 'USDC'], {sources: ['kraken']})
        expect(requested).toEqual([])
        expect(volumes(matrix, 0)).toEqual([[0n, 0n], [0n, 0n]])
        expect(volumes(matrix, 1)).toEqual([[0n, 0n], [0n, 0n]])
    })
})

describe('naming an exchange is not enough on its own', () => {
    class NamedProvider extends PriceProviderBase {
        name = 'named'

        ownDollarIsOne = true

        __getTradeData(market, timestamp, timeframe, count) {
            return this.__processKlines([], timestamp, market.inversed, timeframe, count)
        }
    }

    test('without quote currencies nothing is reported as 1', async () => {
        const provider = new NamedProvider()
        provider.markets = ['BTCUSD']
        const trades = await provider.getTradesData(new Pair(new Asset('USD'), new Asset('USDT')), start, 1, 2, 100)
        expect(trades.map(trade => trade.volume)).toEqual([0n, 0n])
    })

    test('with USD as the first quote currency nothing is reported as 1', async () => {
        const provider = new NamedProvider()
        provider.quoteCurrencies = ['USD', 'USDT']
        provider.markets = ['BTCUSD']
        const trades = await provider.getTradesData(new Pair(new Asset('USD'), new Asset('BTC')), start, 1, 2, 100)
        expect(trades.map(trade => trade.volume)).toEqual([0n, 0n])
    })
})
