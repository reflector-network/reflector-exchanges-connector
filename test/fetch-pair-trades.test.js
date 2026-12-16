/*eslint-disable no-undef */
const TradeData = require('../src/models/trade-data')
const Pair = require('../src/models/pair')
const RequestError = require('../src/providers/request-error')
const Asset = require('../src/models/asset')
const ExchangesPriceProvider = require('../src')

const pair = new Pair(new Asset('USD'), new Asset('BTC'))
const start = 1700000000

/**
 * @param {string} name - provider name
 * @param {Function} getTradesData - stubbed getTradesData
 * @returns {object} provider-shaped stub
 */
function stubProvider(name, getTradesData) {
    return {name, marketsLoadedAt: Date.now(), markets: ['BTCUSDT'], loadMarkets: jest.fn(), getTradesData: jest.fn(getTradesData)}
}

/**
 * @param {number} ts - candle timestamp
 * @param {boolean} completed - confirmation flag
 * @returns {TradeData}
 */
function candle(ts, completed) {
    return new TradeData({ts, volume: '100', quoteVolume: '200', inversed: false, source: 'test', completed})
}

const {fetchMarketTradesData, mergeMarketsTradesData, ensureMarketLoaded} = ExchangesPriceProvider

/**
 * One pair read through one market, the way `first` mode reads it.
 * @param {object} provider - provider or stub
 * @param {Pair} pair - pair to fetch
 * @param {number} timestamp - first candle timestamp
 * @param {number} timeframe - timeframe in minutes
 * @param {number} count - number of candles
 * @param {number} timeout - request timeout
 * @param {number} [deadlineAt] - epoch milliseconds after which no retry starts
 * @returns {Promise<TradeData[]>}
 */
async function fetchPairTradesData(provider, pair, timestamp, timeframe, count, timeout, deadlineAt) {
    const tradesData = await fetchMarketTradesData(provider, pair, {symbol: 'BTCUSDT', inversed: true}, timestamp, timeframe, count, timeout, deadlineAt)
    return mergeMarketsTradesData(provider, [tradesData], timestamp, timeframe, count)
}

beforeAll(() => {
    jest.spyOn(console, 'debug').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
})

afterAll(() => {
    jest.restoreAllMocks()
})

describe('fetching one market', () => {
    test('returns confirmed data on the first attempt', async () => {
        const provider = stubProvider('test', () => [candle(start, true), candle(start + 60, true)])
        const result = await fetchPairTradesData(provider, pair, start, 1, 2, 100)
        expect(result).toHaveLength(2)
        expect(provider.getTradesData).toHaveBeenCalledTimes(1)
    })

    test('keeps confirmed candles and blanks the unconfirmed tail after three attempts', async () => {
        const provider = stubProvider('test', () => [candle(start, true), candle(start + 60, false)])
        const result = await fetchPairTradesData(provider, pair, start, 1, 2, 100)
        expect(provider.getTradesData).toHaveBeenCalledTimes(3)
        expect(result).toHaveLength(2)
        expect(result[0].volume).toBe(1000000000n)
        expect(result[1].volume).toBe(0n)
        expect(result[1].ts).toBe(start + 60)
        expect(result[1].completed).toBe(true)
    })

    test('returns the confirmed window as soon as a retry confirms it', async () => {
        let calls = 0
        const provider = stubProvider('test', () => {
            calls++
            return [candle(start, calls > 1)]
        })
        const result = await fetchPairTradesData(provider, pair, start, 1, 1, 100)
        expect(result[0].completed).toBe(true)
        expect(provider.getTradesData).toHaveBeenCalledTimes(2)
    })

    test('a null result yields count placeholders without retrying', async () => {
        const provider = stubProvider('test', () => null)
        const result = await fetchPairTradesData(provider, pair, start, 5, 3, 100)
        expect(result.map(t => t.ts)).toEqual([start, start + 300, start + 600])
        expect(result.every(t => t.volume === 0n && t.completed)).toBe(true)
        expect(provider.getTradesData).toHaveBeenCalledTimes(1)
    })

    test('retries a retryable request error with back-off, then yields placeholders', async () => {
        const provider = stubProvider('test', () => {
            throw new RequestError('api.example', {status: 503})
        })
        const started = Date.now()
        const result = await fetchPairTradesData(provider, pair, start, 1, 2, 100)
        expect(result).toHaveLength(2)
        expect(provider.getTradesData).toHaveBeenCalledTimes(3)
        expect(Date.now() - started).toBeGreaterThanOrEqual(500)
        expect(console.warn).toHaveBeenCalled()
    })

    test('does not retry a deterministic failure', async () => {
        const provider = stubProvider('test', () => {
            throw new Error('okx: 51001 Instrument ID does not exist')
        })
        const result = await fetchPairTradesData(provider, pair, start, 1, 2, 100)
        expect(result).toHaveLength(2)
        expect(provider.getTradesData).toHaveBeenCalledTimes(1)
    })
})

describe('getPriceData is dense under partial failure', () => {
    test('a pair that fails everywhere still occupies its slot', async () => {
        const [binance] = ExchangesPriceProvider.providers.filter(p => p.name === 'binance')
        const loadMarkets = jest.spyOn(binance, 'loadMarkets').mockImplementation(() => {
            binance.markets = ['BTCUSDT']
            binance.marketsLoadedAt = Date.now()
        })
        const getTradesData = jest.spyOn(binance, 'getTradesData').mockImplementation(p => {
            if (p.quote.name === 'ETH')
                throw new RequestError('api.binance.com', {status: 404})
            return [candle(start, true), candle(start + 60, true)]
        })
        try {
            const matrix = await new ExchangesPriceProvider().getPriceData({assets: ['BTC', 'ETH'], baseAsset: 'USD', from: start, period: 60, count: 2, options: {sources: ['binance'], batchSize: 0, batchDelay: 0, timeout: 100}})
            expect(matrix).toHaveLength(2)
            expect(matrix[0]).toHaveLength(2)
            expect(matrix[1]).toHaveLength(2)
            expect(matrix[0][0][0].volume).toBe(1000000000n)
            expect(matrix[0][1][0].volume).toBe(0n)
            expect(JSON.parse(JSON.stringify(matrix, (_, v) => typeof v === 'bigint' ? v.toString() : v))[1][1]).toHaveLength(1)
        } finally {
            loadMarkets.mockRestore()
            getTradesData.mockRestore()
        }
    })
})

describe('getPriceData deadline', () => {
    /**
     * @param {string} source - provider name
     * @returns {TradeData[]} two confirmed candles
     */
    function answer(source) {
        return [start, start + 60].map(ts => new TradeData({ts, volume: '100', quoteVolume: '200', inversed: false, source, completed: true}))
    }

    /**
     * Replaces a real provider's network calls and gives it a market list, so every pair of the test costs a request
     * @param {string} name - provider name
     * @param {Function} getTradesData - stubbed getTradesData
     * @param {string[]} [markets] - the exchange's market list
     * @returns {{getTradesData: jest.SpyInstance, restore: Function}}
     */
    function mockProvider(name, getTradesData, markets = ['BTCUSDT', 'ETHUSDT']) {
        const [provider] = ExchangesPriceProvider.providers.filter(p => p.name === name)
        const {markets: previousMarkets, marketsLoadedAt, cachedMarkets} = provider
        Object.assign(provider, {markets, marketsLoadedAt: Date.now(), cachedMarkets: {}})
        const trades = jest.spyOn(provider, 'getTradesData').mockImplementation(getTradesData)
        return {
            getTradesData: trades,
            restore: () => {
                Object.assign(provider, {markets: previousMarkets, marketsLoadedAt, cachedMarkets})
                trades.mockRestore()
            }
        }
    }

    const hang = () => new Promise(() => {})
    const later = (ms, value) => new Promise(resolve => setTimeout(() => resolve(value), ms))

    function fetch(assets, sources, options = {}) {
        return new ExchangesPriceProvider().getPriceData({
            assets,
            baseAsset: 'USD',
            from: start,
            period: 60,
            count: 2,
            options: {batchSize: 0, batchDelay: 0, timeout: 100, deadline: 300, sources, ...options}
        })
    }

    const bySource = (trades, source) => trades.find(t => t.source === source)

    let mocks = []
    afterEach(() => {
        mocks.forEach(m => m.restore())
        mocks = []
    })

    test('an exchange that hangs does not hold back the others', async () => {
        mocks = [mockProvider('binance', () => answer('binance')), mockProvider('bybit', hang)]
        const started = Date.now()
        const matrix = await fetch(['BTC'], ['binance', 'bybit'])
        const elapsed = Date.now() - started
        expect(elapsed).toBeGreaterThanOrEqual(290)
        expect(elapsed).toBeLessThan(2000)
        for (const slot of [matrix[0][0], matrix[1][0]]) {
            expect(bySource(slot, 'binance').volume).toBe(1000000000n)
            expect(bySource(slot, 'bybit').volume).toBe(0n) //same placeholder as a failed request
        }
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('1 of 1 pairs from bybit'))
    })

    test('pairs that answered before the deadline are kept', async () => {
        mocks = [mockProvider('bybit', p => (p.quote.name === 'ETH' ? hang() : answer('bybit')))]
        const matrix = await fetch(['BTC', 'ETH'], ['bybit'])
        expect(bySource(matrix[0][0], 'bybit').volume).toBe(1000000000n)
        expect(bySource(matrix[0][1], 'bybit').volume).toBe(0n)
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('1 of 2 pairs from bybit'))
    })

    test('in combine mode a pair is left out until all of its markets have answered', async () => {
        const markets = ['BTCUSDT', 'BTCUSDC', 'ETHUSDT', 'ETHUSDC']
        mocks = [mockProvider('binance', (p, ts, timeframe, count, timeout, market) => (market.symbol === 'ETHUSDC' ? hang() : answer('binance')), markets)]
        const matrix = await fetch(['BTC', 'ETH'], ['binance'], {marketMode: 'combine'})
        expect(bySource(matrix[0][0], 'binance').volume).toBe(2000000000n) //both markets of BTC answered
        expect(bySource(matrix[0][1], 'binance').volume).toBe(0n) //one market of ETH did not
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('1 of 2 pairs from binance'))
    })

    test('no lane starts a request after the deadline', async () => {
        const bybit = mockProvider('bybit', () => later(400, answer('bybit')))
        mocks = [bybit]
        await fetch(['BTC', 'ETH'], ['bybit'], {batchSize: 1})
        await later(300)
        expect(bybit.getTradesData).toHaveBeenCalledTimes(1)
    })

    test('a request whose turn on the lane comes after the deadline does not start', async () => {
        //okx sends no other request in this file, so its first request starts at once and its second is due 400 ms later
        const okx = mockProvider('okx', () => answer('okx'), ['BTC-USDT', 'ETH-USDT'])
        mocks = [okx]
        const matrix = await fetch(['BTC', 'ETH'], ['okx'], {batchSize: 1, batchDelay: 400})
        expect(bySource(matrix[0][0], 'okx').volume).toBe(1000000000n)
        expect(bySource(matrix[0][1], 'okx').volume).toBe(0n)
        await later(300)
        expect(okx.getTradesData).toHaveBeenCalledTimes(1)
    })

    test('no retry starts after the deadline', async () => {
        const provider = stubProvider('test', async () => {
            await later(100)
            throw new RequestError('api.example', {status: 502})
        })
        const result = await fetchPairTradesData(provider, pair, start, 1, 2, 100, Date.now() + 50)
        expect(provider.getTradesData).toHaveBeenCalledTimes(1)
        expect(result.every(t => t.volume === 0n)).toBe(true)
    })

    test('a healthy fetch returns as soon as every exchange answers', async () => {
        mocks = [mockProvider('binance', () => later(20, answer('binance'))), mockProvider('bybit', () => answer('bybit'))]
        const started = Date.now()
        const matrix = await fetch(['BTC'], ['binance', 'bybit'], {deadline: 10000})
        expect(Date.now() - started).toBeLessThan(1000)
        expect(bySource(matrix[0][0], 'binance').volume).toBe(1000000000n)
        expect(bySource(matrix[0][0], 'bybit').volume).toBe(1000000000n)
    })

    test('a missing or invalid deadline falls back to the default instead of ending the fetch at once', async () => {
        mocks = [mockProvider('binance', () => later(50, answer('binance')))]
        for (const deadline of [0, -1, undefined, 'soon']) {
            const matrix = await fetch(['BTC'], ['binance'], {deadline})
            expect(bySource(matrix[0][0], 'binance').volume).toBe(1000000000n)
        }
    })
})

describe('market refresh is aligned to one-hour windows', () => {
    const hour = 60 * 60 * 1000
    afterEach(() => jest.useRealTimers())

    test('does not reload inside the current hour, reloads after the hour turns', async () => {
        const now = Date.UTC(2026, 0, 1, 13, 30) //13:00 starts an hour but not a 6-hour window
        jest.useFakeTimers({now})
        const currentHour = Math.floor(now / hour) * hour
        const fresh = stubProvider('a', () => [])
        fresh.marketsLoadedAt = currentHour + 1
        await ensureMarketLoaded(fresh, 100)
        expect(fresh.loadMarkets).not.toHaveBeenCalled()
        const stale = stubProvider('b', () => [])
        stale.marketsLoadedAt = currentHour - 1
        await ensureMarketLoaded(stale, 100)
        expect(stale.loadMarkets).toHaveBeenCalledTimes(1)
        const empty = stubProvider('c', () => [])
        empty.markets = []
        empty.marketsLoadedAt = now
        await ensureMarketLoaded(empty, 100)
        expect(empty.loadMarkets).toHaveBeenCalledTimes(1)
    })
})
