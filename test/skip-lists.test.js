/*eslint-disable no-undef */
const Asset = require('../src/models/asset')
const Pair = require('../src/models/pair')
const BinancePriceProvider = require('../src/providers/binance-price-provider')
const BitgetPriceProvider = require('../src/providers/bitget-price-provider')
const ExchangesPriceProvider = require('../src')
const {stubExchange, getPriceData} = require('./stub-exchange')

const usd = new Asset('USD')

const lists = [
    ['binance', []],
    ['bitget', ['USDT', 'USDC']],
    ['bitstamp', ['USDC', 'EURC']],
    ['bybit', ['USDT']],
    ['coinbase', []],
    ['cryptocom', ['USDT', 'EURC']],
    ['gate', []],
    ['kraken', []],
    ['kucoin', []],
    ['okx', ['USDT', 'EURC']],
    ['whitebit', ['USDT', 'USDC']]
]

describe('the assets each provider does not price', () => {
    test.each(lists)('%s: %j', (name, skip) => {
        const [provider] = ExchangesPriceProvider.providers.filter(p => p.name === name)
        expect(provider.skip).toEqual(skip)
    })

    test('the table above names every provider', () => {
        expect(ExchangesPriceProvider.providers.map(provider => provider.name).sort()).toEqual(lists.map(([name]) => name))
    })
})

describe('a skipped asset has no dollar market on that provider', () => {
    afterEach(() => {
        jest.restoreAllMocks()
    })

    test('it resolves to nothing although its market is listed', () => {
        const provider = new BitgetPriceProvider()
        provider.markets = ['USDTUSD', 'USDCUSD', 'BTCUSDT']
        expect(provider.getMarkets(new Pair(usd, new Asset('USDT')))).toEqual([])
        expect(provider.getMarkets(new Pair(usd, new Asset('USDC')))).toEqual([])
        expect(provider.getSymbolInfo(new Pair(usd, new Asset('USDT')))).toBeNull()
        expect(provider.getMarkets(new Pair(usd, new Asset('BTC')))).toEqual([{symbol: 'BTCUSDT', inversed: true}])
    })

    test('the pair with USD as the priced asset is skipped too', () => {
        const provider = new BitgetPriceProvider()
        provider.markets = ['USDTUSD']
        expect(provider.getMarkets(new Pair(new Asset('USDT'), usd))).toEqual([])
    })

    test('its markets against anything but USD are still read', () => {
        const provider = new BitgetPriceProvider()
        provider.markets = ['BTCUSDT']
        expect(provider.getMarkets(new Pair(new Asset('USDT'), new Asset('BTC')))).toEqual([{symbol: 'BTCUSDT', inversed: true}])
    })

    test('a provider that does not skip the asset reads the same market', () => {
        const provider = new BinancePriceProvider()
        provider.markets = ['USDTUSD']
        expect(provider.getMarkets(new Pair(usd, new Asset('USDT')))).toEqual([{symbol: 'USDTUSD', inversed: true}])
    })

    test.each(['first', 'combine'])('it keeps its slot and costs no request (%s mode)', async marketMode => {
        const {requested} = stubExchange('okx', ['USDT-USD', 'EURC-USDC', 'BTC-USDT'], () => ({code: '0', data: []}))
        const matrix = await getPriceData(['USDT', 'EURC', 'BTC'], {sources: ['okx'], marketMode})
        expect(requested).toEqual(['BTC-USDT'])
        expect(matrix.map(slot => slot.map(assetTrades => assetTrades.length))).toEqual([[1, 1, 1], [1, 1, 1]])
        expect(matrix.map(slot => [slot[0][0].volume, slot[1][0].volume])).toEqual([[0n, 0n], [0n, 0n]])
        expect(matrix.every(slot => slot[0][0].source === 'okx' && slot[0][0].completed)).toBe(true)
    })

    test('a skipped first quote currency stays empty', async () => {
        const {requested} = stubExchange('bybit', ['USDTUSD', 'BTCUSDT'], () => ({retCode: 0, result: {list: []}}))
        const matrix = await getPriceData(['USDT'], {sources: ['bybit']})
        expect(requested).toEqual([])
        expect(matrix.map(slot => [slot[0][0].volume, slot[0][0].quoteVolume])).toEqual([[0n, 0n], [0n, 0n]])
    })
})
