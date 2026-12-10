/*eslint-disable class-methods-use-this */
const TradeData = require('../models/trade-data')
const PriceProviderBase = require('./price-provider-base')

const baseApiUrl = 'https://api.exchange.coinbase.com'

class CoinbasePriceProvider extends PriceProviderBase {
    constructor(apiKey, secret) {
        super(apiKey, secret)
    }

    name = 'coinbase'

    quoteCurrencies = ['USD', 'USDT', 'USDC']

    /**
     * Coinbase answers errors with an object {message} where a list is expected.
     * @param {any} data - response payload
     * @returns {any[]}
     */
    __requireList(data) {
        if (data && !Array.isArray(data) && data.message !== undefined)
            throw new Error(`coinbase: ${data.message}`)
        return this.__requireArray(data)
    }

    async __loadMarkets(timeout) {
        const marketsUrl = `${baseApiUrl}/products`
        const response = await this.__makeRequest(marketsUrl, {timeout})
        const markets = this.__requireList(response.data)
        return markets
            .filter(market => market.status.toUpperCase() === 'ONLINE')
            .map(market => market.id)
    }

    async __isMarketTradable(symbol, timeout) {
        const url = `${baseApiUrl}/products/${encodeURIComponent(symbol)}`
        let response
        try {
            response = await this.__makeRequest(url, {timeout})
        } catch (e) {
            if (e?.status === 404)
                return false //the exchange does not have this market
            throw e
        }
        const product = response.data
        if (product && !Array.isArray(product) && product.message !== undefined)
            throw new Error(`coinbase: ${product.message}`)
        //a product without its id and status cannot be read: no answer
        if (!product || typeof product !== 'object' || Array.isArray(product) || typeof product.id !== 'string' || typeof product.status !== 'string')
            throw new Error('coinbase: unexpected product payload')
        return product.id === symbol && product.status.toUpperCase() === 'ONLINE'
    }

    async __getTradeData(market, timestamp, timeframe, count, timeout) {
        const timeframeSeconds = timeframe * 60
        const end = timestamp + ((count - 1) * timeframeSeconds) //end is inclusive, so we need to subtract 1
        const klinesUrl = `${baseApiUrl}/products/${market.symbol}/candles?granularity=${timeframe}m&start=${timestamp}&end=${end}`
        const response = await this.__makeRequest(klinesUrl, {timeout})
        const klines = this.__requireList(response.data)
        return this.__processKlines(klines, timestamp, market.inversed, timeframe, count)
    }

    __processSingleKline(kline, inversed) {
        const [ts, low, high, open, close, volume] = [
            PriceProviderBase.toNumber(kline[0], 'timestamp'),
            PriceProviderBase.toNumber(kline[1], 'low'),
            PriceProviderBase.toNumber(kline[2], 'high'),
            PriceProviderBase.toNumber(kline[3], 'open'),
            PriceProviderBase.toNumber(kline[4], 'close'),
            PriceProviderBase.toNumber(kline[5], 'volume')
        ]
        return new TradeData({
            ts,
            volume: PriceProviderBase.validateAmount(kline[5], 'volume'),
            quoteVolume: volume * ((close + open + high + low) / 4), //volume * average price; coinbase has no quote volume
            inversed,
            source: this.name,
            completed: true //there is no indicator to determine if the candle is closed
        })
    }

    __formatSymbol(base, quote) {
        return `${base}-${quote}`
    }
}

module.exports = CoinbasePriceProvider
