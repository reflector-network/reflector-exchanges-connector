/*eslint-disable no-undef */
const ExchangesPriceProvider = require('../src')
const {assets, getTimestamp} = require('./test-utils')

const data = []
const proxies = [
    'http://localhost:8081',
    'http://localhost:8082'
]

describe('index', () => {
    beforeAll(() => {
        console.log = (...args) => {
            data.push(args)
        }
        console.error = (...args) => {
            data.push(args)
        }
        console.warn = (...args) => {
            data.push(args)
        }
        console.info = (...args) => {
            data.push(args)
        }
        console.debug = (...args) => {
            data.push(args)
        }
        jest.setTimeout(60000)
    })

    tradesData = []
    const timeframe = 60
    const count = 100
    const timestamp = getTimestamp() - (timeframe * count)

    it('get prices', async () => {
        const provider = new ExchangesPriceProvider()
        tradesData = await provider.getPriceData({assets, baseAsset: 'USD', from: timestamp, period: timeframe, count, options: {batchSize: 5, batchDelay: 1000, timeout: 3000, sources: ['binance', 'bybit', 'kraken', 'gate', 'okx', 'coinbase', 'bitstamp', 'cryptocom', 'kucoin', 'bitget', 'whitebit']}})
        expect(tradesData.length).toBe(count)
        expect(tradesData[0].length).toBe(assets.length)
    }, 30000)

    it('combine adds the other markets of a source to the first one', async () => {
        const provider = new ExchangesPriceProvider()
        const options = {batchSize: 5, batchDelay: 1000, timeout: 3000, sources: ['binance']}
        const request = {assets: ['BTC', 'ETH'], baseAsset: 'USD', from: timestamp, period: timeframe, count: 10}
        const first = await provider.getPriceData({...request, options})
        const combined = await provider.getPriceData({...request, options: {...options, marketMode: 'combine'}})
        let larger = 0
        for (let i = 0; i < request.count; i++) {
            for (let a = 0; a < request.assets.length; a++) {
                const [firstTrade] = first[i][a]
                const [combinedTrade] = combined[i][a]
                if (combinedTrade.volume === 0n) //a failed market blanks the pair
                    continue
                expect(combinedTrade.volume >= firstTrade.volume).toBe(true)
                if (combinedTrade.volume > firstTrade.volume)
                    larger++
            }
        }
        expect(larger).toBeGreaterThan(0)
    }, 30000)

    it.skip('get prices with gateway', async () => {
        const provider = new ExchangesPriceProvider()
        provider.setGateway(proxies, null, true)
        const newTradesData = await provider.getPriceData({assets, baseAsset: 'USD', from: timestamp, period: timeframe, count, options: {batchSize: 10, batchDelay: 1000, timeout: 3000, sources: ['binance', 'bybit', 'kraken', 'gate', 'okx', 'coinbase', 'bitstamp', 'cryptocom', 'kucoin', 'bitget', 'whitebit']}})
        expect(newTradesData.length).toBe(count)
        provider.setGateway(null)
        expect(newTradesData[0].length).toBe(tradesData[0].length)
        for (let i = 0; i < tradesData.length; i++) {
            const currentAssetTrades = tradesData[i]
            const newCurrentAssetTrades = newTradesData[i]
            expect(newCurrentAssetTrades.length).toBe(currentAssetTrades.length)
            for (let j = 0; j < currentAssetTrades.length; j++) {
                const providerTrades = currentAssetTrades[j]
                const newProviderTrades = newCurrentAssetTrades[j]
                expect(newProviderTrades.length).toBe(providerTrades.length)
                for (let c = 0; c < providerTrades.length; c++) {
                    const trade = providerTrades[c]
                    const newTrade = newProviderTrades[c]
                    expect(newTrade.source).toBe(trade.source)
                    expect(newTrade.volume).toBe(trade.volume)
                    expect(newTrade.quoteVolume).toBe(trade.quoteVolume)
                }
            }
        }
    }, 30000)

    it('the default exchanges resolve their rate routes', async () => {
        const {getRoute} = require('../src/conversion')
        const expected = {
            binance: [1, 1], bitget: [1, 1], whitebit: [1, 1], kraken: [1, 1], bitstamp: [1, 1],
            bybit: [1, 2], okx: [1, 2], coinbase: [1, 2], kucoin: [0, 0]
        }
        for (const [name, lengths] of Object.entries(expected)) {
            const provider = ExchangesPriceProvider.providers.find(p => p.name === name)
            await provider.loadMarkets(10000)
            const found = ['USDT', 'USDC'].map(coin => getRoute(provider, coin, 2)?.length ?? 0)
            expect([name, ...found]).toEqual([name, ...lengths])
        }
    }, 60000)
})