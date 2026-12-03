/*eslint-disable class-methods-use-this */
const TradeData = require('../models/trade-data')
const PriceProviderBase = require('./price-provider-base')

const baseApiUrl = 'https://api.binance.com/api/v3'

class BinancePriceProvider extends PriceProviderBase {
    constructor(apiKey, secret) {
        super(apiKey, secret)
    }

    name = 'binance'

    quoteCurrencies = ['USDT', 'USDC', 'USD']

    /**
     * Binance answers errors with HTTP 200 and an object {code, msg} where a list is expected.
     * @param {any} data - response payload
     * @returns {any[]}
     */
    __requireList(data) {
        if (data && !Array.isArray(data) && data.code !== undefined)
            throw new Error(`binance: ${data.code} ${data.msg}`)
        return this.__requireArray(data)
    }

    async __loadMarkets(timeout) {
        //permission sets make the full list ~17 MiB, above the 5 MiB body cap; trading symbols without them are ~2.4 MiB
        const marketsUrl = `${baseApiUrl}/exchangeInfo?showPermissionSets=false&symbolStatus=TRADING`
        const response = await this.__makeRequest(marketsUrl, {timeout})
        const markets = this.__requireList(response.data?.symbols ?? response.data)
        return markets
            .filter(market => market.status === 'TRADING')
            .map(market => market.symbol)
    }

    async __isMarketTradable(symbol, timeout) {
        const url = `${baseApiUrl}/exchangeInfo?symbol=${encodeURIComponent(symbol)}&showPermissionSets=false`
        let response
        try {
            response = await this.__makeRequest(url, {timeout})
        } catch (e) {
            if (e?.status === 400)
                return false //the exchange does not have this market
            throw e
        }
        //the answer is an object with a `symbols` list; a bare list is not it, and cannot be read: no answer
        if (Array.isArray(response.data))
            throw new Error('binance: unexpected exchangeInfo payload')
        const entry = this.__requireList(response.data?.symbols ?? response.data).find(market => market.symbol === symbol)
        return entry?.status === 'TRADING'
    }

    async __getTradeData(market, timestamp, timeframe, count, timeout) {
        const klinesUrl = `${baseApiUrl}/klines?symbol=${market.symbol}&interval=${timeframe}m&startTime=${timestamp * 1000}&limit=${count}`
        const response = await this.__makeRequest(klinesUrl, {timeout})
        const klines = this.__requireList(response.data)
        return this.__processKlines(klines, timestamp, market.inversed, timeframe, count)
    }

    __processSingleKline(kline, inversed) {
        return new TradeData({
            ts: PriceProviderBase.toNumber(kline[0], 'timestamp') / 1000,
            volume: PriceProviderBase.validateAmount(kline[5], 'volume'),
            quoteVolume: PriceProviderBase.validateAmount(kline[7], 'quote volume'),
            inversed,
            source: this.name,
            completed: true //there is no indicator to determine if the candle is closed
        })
    }
}

module.exports = BinancePriceProvider
