/*eslint-disable no-undef */
const BinancePriceProvider = require('../src/providers/binance-price-provider')
const CoinbasePriceProvider = require('../src/providers/coinbase-price-provider')
const OkxPriceProvider = require('../src/providers/okx-price-provider')
const KucoinPriceProvider = require('../src/providers/kucoin-price-provider')
const {getRoute, stablecoins} = require('../src/conversion')

const withMarkets = (provider, markets) => Object.assign(provider, {markets})
const legs = route => route.map(leg => [leg.pair.name, leg.market.symbol, leg.market.inversed])

describe('the rate route of a coin', () => {
    test('the two coins', () => {
        expect(stablecoins).toEqual(['USDT', 'USDC'])
    })
    test('a direct market is one step, also when two steps are allowed and possible', () => {
        const binance = withMarkets(new BinancePriceProvider(), ['USDTUSD', 'USDCUSD', 'USDCUSDT'])
        expect(legs(getRoute(binance, 'USDT', 1))).toEqual([['USD/USDT', 'USDTUSD', true]])
        expect(legs(getRoute(binance, 'USDC', 2))).toEqual([['USD/USDC', 'USDCUSD', true]])
    })
    test('without a direct market, two steps go through the other coin', () => {
        const coinbase = withMarkets(new CoinbasePriceProvider(), ['USDT-USD', 'USDT-USDC'])
        expect(legs(getRoute(coinbase, 'USDC', 2))).toEqual([['USDT/USDC', 'USDT-USDC', false], ['USD/USDT', 'USDT-USD', true]])
        const okx = withMarkets(new OkxPriceProvider(), ['USDT-USD', 'USDC-USDT'])
        expect(legs(getRoute(okx, 'USDC', 2))).toEqual([['USDT/USDC', 'USDC-USDT', true], ['USD/USDT', 'USDT-USD', true]])
    })
    test('one step allowed: no route without a direct market', () => {
        expect(getRoute(withMarkets(new CoinbasePriceProvider(), ['USDT-USD', 'USDT-USDC']), 'USDC', 1)).toBeNull()
    })
    test('two steps need both the cross market and the other coin\'s dollar market', () => {
        expect(getRoute(withMarkets(new KucoinPriceProvider(), ['BTC-USDT', 'USDC-USDT']), 'USDT', 2)).toBeNull()
        expect(getRoute(withMarkets(new OkxPriceProvider(), ['USDT-USD', 'BTC-USDT']), 'USDC', 2)).toBeNull()
    })
    test('only 1 or 2 steps give a route, also when a direct market exists', () => {
        const binance = withMarkets(new BinancePriceProvider(), ['USDTUSD'])
        expect(getRoute(binance, 'USDT', 1)).not.toBeNull()
        for (const steps of [0, 3, undefined, '2', null])
            expect(getRoute(binance, 'USDT', steps)).toBeNull()
    })
})
