/*eslint-disable no-undef */
const BitgetPriceProvider = require('../src/providers/bitget-price-provider')
const {getPriceTest, loadMarkets, pairs} = require('./test-utils')

const provider = new BitgetPriceProvider()

describe('BitgetPriceProvider', () => {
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