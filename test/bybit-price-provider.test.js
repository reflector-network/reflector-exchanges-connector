/*eslint-disable no-undef */
const BybitPriceProvider = require('../src/providers/bybit-price-provider')
const {getPriceTest, pairs, loadMarkets} = require('./test-utils')

const provider = new BybitPriceProvider()

describe('BybitPriceProvider', () => {
    it('load markets', async () => {
        await loadMarkets(provider)
    })

    it('get price', async () => {
        await getPriceTest(provider, pairs.normalPair)
    })

    it('get price for inverted pair', async () => {
        await getPriceTest(provider, pairs.invertedPair)
    })

    it('get price for invalid pair', async () => {
        await getPriceTest(provider, pairs.invalidPair, 5, true)
    })

    it('market status', async () => {
        expect(await provider.isMarketTradable('USDTUSD', 5000)).toBe(true)
        expect(await provider.isMarketTradable('ZZZQQQUSD', 5000)).toBe(false)
    })
})