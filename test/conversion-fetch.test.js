/*eslint-disable no-undef */
const ExchangesPriceProvider = require('../src')
const RequestError = require('../src/providers/request-error')
const {start, stubExchange, getPriceData, binanceKline, okxKline} = require('./stub-exchange')

//BTC: 2 BTC for 200,000 USDT, then 1 BTC for 100,000 USDT. USDT: 0.95 dollars, then exactly 1 dollar
const binance = {
    USDTUSD: [binanceKline(start, '1000', '950'), binanceKline(start + 60, '1000', '1000')],
    BTCUSDT: [binanceKline(start, '2', '200000'), binanceKline(start + 60, '1', '100000')],
    BTCUSD: [binanceKline(start, '0.25', '25'), binanceKline(start + 60, '0', '0')],
    ETHUSD: [binanceKline(start, '1', '3000'), binanceKline(start + 60, '1', '3000')],
    BTCEURC: [binanceKline(start, '1', '90000'), binanceKline(start + 60, '1', '90000')]
}
//EURC: 100 EURC for 120 USDC. USDC: 1,000 USDC for 950 USDT. USDT: exactly 1 dollar
const okx = {
    'EURC-USDC': [okxKline(start, '100', '120', true), okxKline(start + 60, '100', '120', true)],
    'USDC-USDT': [okxKline(start, '1000', '950', true), okxKline(start + 60, '1000', '950', true)],
    'USDT-USD': [okxKline(start, '500', '500', true), okxKline(start + 60, '500', '500', true)],
    'BTC-USDT': [okxKline(start, '2', '200000', true), okxKline(start + 60, '1', '100000', true)]
}

/**
 * @param {object} klines - answers by symbol; an Error is thrown
 * @param {object} [delays] - milliseconds to wait before answering, by symbol
 * @returns {Function}
 */
function answers(klines, delays = {}) {
    return async symbol => {
        if (delays[symbol])
            await new Promise(resolve => setTimeout(resolve, delays[symbol]))
        if (klines[symbol] instanceof Error)
            throw klines[symbol]
        return klines[symbol]
    }
}
const stubBinance = (markets, klines = binance, delays, status) => stubExchange('binance', markets, answers(klines, delays), status)
const stubOkx = (markets, klines = okx, status) => stubExchange('okx', markets, async symbol => ({code: '0', data: await answers(klines)(symbol)}), status)
const notTradable = symbols => symbol => !symbols.includes(symbol)
//the status requests of a stubbed exchange, so that none is left running into the next test
const statusSettled = exchange => Promise.allSettled(exchange.provider.isMarketTradable.mock.results.map(result => result.value))
const volumes = (matrix, assetIndex = 0) => matrix.map(slot => slot[assetIndex][0].volume)
const coins = (matrix, assetIndex = 0) => matrix.map(slot => slot[assetIndex][0].quoteVolume)
//every figure of the matrix: [volume, quoteVolume] of each trade, per asset, per slot
const figures = matrix => matrix.map(slot => slot.map(trades => trades.map(trade => [trade.volume, trade.quoteVolume])))

/**
 * Waits until every stubbed request has answered and what follows the answer has run, so that nothing of a test is
 * left running into the next one
 * @param {{provider: object}} exchange - the stubbed exchange
 * @returns {Promise<void>}
 */
async function settled(exchange) {
    await Promise.allSettled(exchange.provider.__makeRequest.mock.results.map(result => result.value))
    //what follows an answer runs in promise callbacks only, which all run before the next turn of the event loop
    await new Promise(resolve => setImmediate(resolve))
}

/**
 * @returns {{promise: Promise<void>, resolve: Function}} a promise and the function that resolves it
 */
function deferred() {
    let resolve
    const promise = new Promise(done => {
        resolve = done
    })
    return {promise, resolve}
}

beforeEach(() => {
    for (const level of ['debug', 'info', 'warn'])
        jest.spyOn(console, level).mockImplementation(() => {})
})
afterEach(() => {
    jest.restoreAllMocks()
})

describe('the fetch converts USDT and USDC amounts to dollars', () => {
    test('by default a coin without a market of its own against dollars is counted as dollars', async () => {
        const {requested} = stubOkx(['EURC-USDC', 'USDC-USDT', 'USDT-USD'])
        const matrix = await getPriceData(['EURC'], {sources: ['okx']})
        expect(volumes(matrix)).toEqual([1200000000n, 1200000000n])
        expect(requested).toEqual(['EURC-USDC'])
    })

    test('a USDT-priced market is converted with the exchange\'s own rate, minute by minute', async () => {
        const {requested} = stubBinance(['USDTUSD', 'BTCUSDT'])
        const matrix = await getPriceData(['BTC'], {sources: ['binance']})
        expect(volumes(matrix)).toEqual([1900000000000n, 1000000000000n])
        expect(coins(matrix)).toEqual([20000000n, 10000000n])
        expect(requested).toEqual(['USDTUSD', 'BTCUSDT'])
        expect(matrix[0]).toHaveLength(1)
    })

    test('USDT asked for as an asset is requested once and reported as it is', async () => {
        const {requested} = stubBinance(['USDTUSD', 'BTCUSDT'])
        const matrix = await getPriceData(['BTC', 'USDT'], {sources: ['binance']})
        expect(requested).toEqual(['USDTUSD', 'BTCUSDT'])
        expect(volumes(matrix, 1)).toEqual([9500000000n, 10000000000n])
        expect(volumes(matrix, 0)).toEqual([1900000000000n, 1000000000000n])
    })

    test('steps 0 reads USDT as dollars and asks for no rate', async () => {
        const {requested} = stubBinance(['USDTUSD', 'BTCUSDT'])
        const matrix = await getPriceData(['BTC'], {sources: ['binance'], conversionSteps: 0})
        expect(volumes(matrix)).toEqual([2000000000000n, 1000000000000n])
        expect(requested).toEqual(['BTCUSDT'])
    })

    test('an unknown steps value is rejected', async () => {
        stubBinance(['USDTUSD', 'BTCUSDT']) //so that no request reaches the network if the value were let through
        await expect(getPriceData(['BTC'], {sources: ['binance'], conversionSteps: 3})).rejects.toThrow('Unknown conversion steps: 3')
        //the number only: a string is not read as one
        await expect(getPriceData(['BTC'], {sources: ['binance'], conversionSteps: '2'})).rejects.toThrow('Unknown conversion steps: 2')
    })

    test('a market priced in dollars is not converted and needs no rate', async () => {
        const {requested} = stubBinance(['USDTUSD', 'BTCUSD'])
        const matrix = await getPriceData(['BTC'], {sources: ['binance']})
        expect(requested).toEqual(['BTCUSD'])
        expect(volumes(matrix)).toEqual([250000000n, 0n])
    })

    test('no rate market: counted as dollars', async () => {
        stubBinance(['BTCUSDT'])
        const matrix = await getPriceData(['BTC'], {sources: ['binance']})
        expect(volumes(matrix)).toEqual([2000000000000n, 1000000000000n])
    })

    test('no trade on the rate market: that minute is counted as dollars', async () => {
        stubBinance(['USDTUSD', 'BTCUSDT'], {...binance, USDTUSD: [binanceKline(start, '0', '0'), binanceKline(start + 60, '1000', '950')]})
        const matrix = await getPriceData(['BTC'], {sources: ['binance']})
        expect(volumes(matrix)).toEqual([2000000000000n, 950000000000n])
    })

    test('a failed rate request blanks the markets it converts, and they are not requested', async () => {
        const {requested} = stubBinance(['USDTUSD', 'BTCUSDT', 'ETHUSD'], {...binance, USDTUSD: new RequestError('api.binance.com', {status: 400})})
        const matrix = await getPriceData(['BTC', 'ETH'], {sources: ['binance'], batchSize: 1, batchDelay: 50})
        expect(requested).toEqual(['USDTUSD', 'ETHUSD'])
        expect(volumes(matrix, 0)).toEqual([0n, 0n])
        expect(coins(matrix, 0)).toEqual([0n, 0n])
        expect(volumes(matrix, 1)).toEqual([30000000000n, 30000000000n])
    })

    test('two steps go through the other coin', async () => {
        const {requested} = stubOkx(['EURC-USDC', 'USDC-USDT', 'USDT-USD'])
        const matrix = await getPriceData(['EURC'], {sources: ['okx'], conversionSteps: 2})
        expect(volumes(matrix)).toEqual([1140000000n, 1140000000n])
        expect(coins(matrix)).toEqual([1000000000n, 1000000000n])
        expect(requested).toEqual(['USDC-USDT', 'USDT-USD', 'EURC-USDC'])
    })

    test('one step allowed: a coin without a direct market is counted as dollars', async () => {
        const {requested} = stubOkx(['EURC-USDC', 'USDC-USDT', 'USDT-USD'])
        const matrix = await getPriceData(['EURC'], {sources: ['okx'], conversionSteps: 1})
        expect(volumes(matrix)).toEqual([1200000000n, 1200000000n])
        expect(requested).toEqual(['EURC-USDC'])
    })

    test('an unconfirmed rate candle blanks its own minute', async () => {
        stubOkx(['BTC-USDT', 'USDT-USD'], {...okx, 'USDT-USD': [okxKline(start, '1000', '950', true), okxKline(start + 60, '1000', '950', false)]})
        const matrix = await getPriceData(['BTC'], {sources: ['okx']})
        expect(volumes(matrix)).toEqual([1900000000000n, 0n])
    })

    test('combine converts each market by its own coin before the sum', async () => {
        stubBinance(['USDTUSD', 'BTCUSDT', 'BTCUSD'])
        const matrix = await getPriceData(['BTC'], {sources: ['binance'], marketMode: 'combine'})
        expect(volumes(matrix)).toEqual([1900250000000n, 1000000000000n])
        expect(coins(matrix)).toEqual([22500000n, 10000000n])
    })

    test('a rate request still running at the limit leaves its pairs blank and delivers the rest', async () => {
        const exchange = stubBinance(['USDTUSD', 'BTCUSDT', 'ETHUSD'], binance, {USDTUSD: 400})
        const matrix = await getPriceData(['BTC', 'ETH'], {sources: ['binance'], deadline: 150})
        await settled(exchange)
        expect(volumes(matrix, 0)).toEqual([0n, 0n])
        expect(volumes(matrix, 1)).toEqual([30000000000n, 30000000000n])
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('1 of 2 pairs from binance'))
    })

    test('with one lane, a slow rate request does not hold back the next start', async () => {
        const exchange = stubBinance(['USDTUSD', 'BTCUSDT', 'ETHUSD'], binance, {USDTUSD: 300})
        const matrix = await getPriceData(['BTC', 'ETH'], {sources: ['binance'], batchSize: 1, batchDelay: 0})
        await settled(exchange)
        //a lane waits for its asset requests, not for a rate request
        expect(exchange.startedAt[1] - exchange.startedAt[0]).toBeLessThan(150)
        expect(exchange.startedAt[2] - exchange.startedAt[0]).toBeLessThan(150)
        expect(volumes(matrix, 0)[0]).toBe(1900000000000n)
    })

    test('an exchange whose market list cannot be loaded asks for nothing', async () => {
        const exchange = stubBinance([])
        exchange.provider.__loadMarkets.mockRejectedValue(new RequestError('api.binance.com', {status: 400}))
        const matrix = await getPriceData(['BTC'], {sources: ['binance']})
        expect(volumes(matrix)).toEqual([0n, 0n])
        expect(exchange.requested).toEqual([])
    })

    test('a base asset other than USD is not converted', async () => {
        const {requested} = stubBinance(['BTCEURC', 'USDTUSD'])
        const matrix = await new ExchangesPriceProvider().getPriceData({assets: ['BTC'], baseAsset: 'EURC', from: start, period: 60, count: 2, options: {batchSize: 0, batchDelay: 0, timeout: 100, sources: ['binance']}})
        expect(requested).toEqual(['BTCEURC'])
        expect(volumes(matrix)).toEqual([900000000000n, 900000000000n])
    })

    test('a cross market or a rate market listed the other way round gives the same figure', async () => {
        //120 USDC, at 0.95 USDT, at 0.95 dollars
        stubOkx(['EURC-USDC', 'USDC-USDT', 'USDT-USD'], {...okx, 'USDT-USD': [okxKline(start, '500', '475', true), okxKline(start + 60, '500', '475', true)]})
        const listed = await getPriceData(['EURC'], {sources: ['okx'], conversionSteps: 2})
        expect(volumes(listed)).toEqual([1083000000n, 1083000000n])
        stubOkx(['EURC-USDC', 'USDT-USDC', 'USD-USDT'], {
            ...okx,
            'USDT-USDC': [okxKline(start, '950', '1000', true), okxKline(start + 60, '950', '1000', true)],
            'USD-USDT': [okxKline(start, '475', '500', true), okxKline(start + 60, '475', '500', true)]
        })
        const reversed = await getPriceData(['EURC'], {sources: ['okx'], conversionSteps: 2})
        expect(volumes(reversed)).toEqual([1083000000n, 1083000000n])
    })

    test('the same answers give the same figures whichever request answers first', async () => {
        //the rate, the USDT-priced market and the USD-priced markets; in combine mode BTC is read from BTCUSDT and BTCUSD
        const markets = ['USDTUSD', 'BTCUSDT', 'BTCUSD', 'ETHUSD']
        const groups = {USDTUSD: 'rate', BTCUSDT: 'usdt', BTCUSD: 'usd', ETHUSD: 'usd'}
        const orders = [
            ['rate', 'usdt', 'usd'], //the rate first
            ['usdt', 'usd', 'rate'], //the rate last
            ['usdt', 'rate', 'usd'], //the rate between the two asset answers
            ['usd', 'rate', 'usdt'] //the same, the other way round
        ]
        const expected = {
            first: [
                [[[1900000000000n, 20000000n]], [[30000000000n, 10000000n]]],
                [[[1000000000000n, 10000000n]], [[30000000000n, 10000000n]]]
            ],
            combine: [
                [[[1900250000000n, 22500000n]], [[30000000000n, 10000000n]]],
                [[[1000000000000n, 10000000n]], [[30000000000n, 10000000n]]]
            ]
        }
        //every request at once (batchSize 0): first mode sends USDTUSD, BTCUSDT and ETHUSD, combine mode BTCUSD too
        const requestCount = {first: 3, combine: 4}
        for (const marketMode of ['first', 'combine']) {
            const runs = []
            for (const order of orders) {
                //every answer is held until all requests are in, then let through one group at a time, in this order,
                //each handled to the end before the next: no timer decides the order
                const gates = {rate: deferred(), usdt: deferred(), usd: deferred()}
                const allIn = deferred()
                let waiting = 0
                const answered = []
                const exchange = stubExchange('binance', markets, async symbol => {
                    waiting++
                    if (waiting === requestCount[marketMode])
                        allIn.resolve()
                    await gates[groups[symbol]].promise
                    answered.push(groups[symbol])
                    return binance[symbol]
                })
                const fetching = getPriceData(['BTC', 'ETH'], {sources: ['binance'], marketMode})
                await allIn.promise
                for (const group of order) {
                    gates[group].resolve()
                    await new Promise(resolve => setImmediate(resolve))
                }
                const matrix = await fetching
                await settled(exchange)
                //the order really happened
                expect(answered.filter((group, i) => group !== answered[i - 1])).toEqual(order)
                runs.push(figures(matrix))
            }
            for (const run of runs)
                expect(run).toEqual(runs[0])
            expect(runs[0]).toEqual(expected[marketMode])
        }
    })

    test('a rate request that fails after the markets it converts were sent gives the same figures as when they are not requested', async () => {
        const markets = ['USDTUSD', 'BTCUSDT', 'ETHUSD']
        const failing = {...binance, USDTUSD: new RequestError('api.binance.com', {status: 400})}
        //every request at once (batchSize 0): BTCUSDT is sent before the rate has failed, and comes out blank when it is
        //converted
        const together = stubBinance(markets, failing)
        const sent = await getPriceData(['BTC', 'ETH'], {sources: ['binance'], batchSize: 0})
        await settled(together)
        expect(together.requested).toEqual(['USDTUSD', 'BTCUSDT', 'ETHUSD'])
        expect(volumes(sent, 0)).toEqual([0n, 0n])
        expect(coins(sent, 0)).toEqual([0n, 0n])
        expect(volumes(sent, 1)).toEqual([30000000000n, 30000000000n])
        //the other path, as in the test of a failed rate request: one lane, and the rate has failed before the lane's next
        //start, so BTCUSDT is not sent
        const apart = stubBinance(markets, failing)
        const skipped = await getPriceData(['BTC', 'ETH'], {sources: ['binance'], batchSize: 1, batchDelay: 50})
        await settled(apart)
        expect(apart.requested).toEqual(['USDTUSD', 'ETHUSD'])
        expect(figures(sent)).toEqual(figures(skipped))
        expect(figures(sent)).toEqual([
            [[[0n, 0n]], [[30000000000n, 10000000n]]],
            [[[0n, 0n]], [[30000000000n, 10000000n]]]
        ])
    })

    test('a request whose failure escapes the retry loop counts as a failed market', async () => {
        //a rejection without an error object: the retry loop reads its message, which throws out of fetchMarketTradesData
        const exchange = stubExchange('binance', ['USDTUSD', 'BTCUSDT', 'ETHUSD'], symbol => (symbol === 'USDTUSD' ? Promise.reject(null) : binance[symbol]))
        const matrix = await getPriceData(['BTC', 'ETH'], {sources: ['binance'], deadline: 1000})
        await settled(exchange)
        expect(exchange.requested).toEqual(['USDTUSD', 'BTCUSDT', 'ETHUSD'])
        //the failed rate blanks BTC, which is delivered blank rather than left out
        expect(volumes(matrix, 0)).toEqual([0n, 0n])
        expect(coins(matrix, 0)).toEqual([0n, 0n])
        expect(volumes(matrix, 1)).toEqual([30000000000n, 30000000000n])
        expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('did not answer'))
        //the failure is not silent: one warning names the market and the provider, with the reason's message
        const failures = () => console.warn.mock.calls.map(([line]) => line).filter(line => String(line).startsWith('Failed to get data for'))
        expect(failures()).toHaveLength(1)
        expect(failures()[0]).toMatch(/^Failed to get data for USD\/USDT \(USDTUSD\) from binance: \S/)
        expect(failures()[0]).not.toContain('unknown error')
        //a reason without a message is written as a fixed text, never as the value itself
        console.warn.mockClear()
        const unreadable = {
            get message() {
                throw Object.create(null)
            }
        }
        const again = stubExchange('binance', ['USDTUSD', 'BTCUSDT', 'ETHUSD'], symbol => (symbol === 'USDTUSD' ? Promise.reject(unreadable) : binance[symbol]))
        await getPriceData(['BTC', 'ETH'], {sources: ['binance'], deadline: 1000})
        await settled(again)
        expect(failures()).toEqual(['Failed to get data for USD/USDT (USDTUSD) from binance: unknown error'])
    })
})

describe('two exchanges in one fetch', () => {
    //OKX's USDT is worth 0.90 dollars in both minutes; Binance's is 0.95, then 1
    const okxRate = {...okx, 'USDT-USD': [okxKline(start, '500', '450', true), okxKline(start + 60, '500', '450', true)]}
    //the trades of the matrix's first asset, by the exchange they came from: [volume, quoteVolume] per minute
    const bySource = (matrix, source) => matrix.map(slot => slot[0]
        .filter(trade => trade.source === source)
        .map(trade => [trade.volume, trade.quoteVolume]))
    //Binance: 2 BTC for 200,000 USDT at 0.95 is 190,000 dollars; 1 BTC for 100,000 USDT at 1 is 100,000 dollars
    const binanceFigures = [[[1900000000000n, 20000000n]], [[1000000000000n, 10000000n]]]
    //OKX: 2 BTC for 200,000 USDT at 0.90 is 180,000 dollars; 1 BTC for 100,000 USDT at 0.90 is 90,000 dollars
    const okxFigures = [[[1800000000000n, 20000000n]], [[900000000000n, 10000000n]]]
    const line = ts => console.info.mock.calls.map(call => call[0]).find(entry => entry?.msg === 'Dollar conversion' && entry.ts === ts)

    test('each exchange is converted with its own rate', async () => {
        const first = stubBinance(['USDTUSD', 'BTCUSDT'])
        const second = stubOkx(['BTC-USDT', 'USDT-USD'], okxRate)
        const matrix = await getPriceData(['BTC'], {sources: ['binance', 'okx']})
        await settled(first)
        await settled(second)
        expect(bySource(matrix, 'binance')).toEqual(binanceFigures)
        expect(bySource(matrix, 'okx')).toEqual(okxFigures)
        expect(first.requested).toEqual(['USDTUSD', 'BTCUSDT'])
        expect(second.requested).toEqual(['USDT-USD', 'BTC-USDT'])
        expect(line(start).rates).toEqual({binance: {USDT: '0.9500000 (USDTUSD)'}, okx: {USDT: '0.9000000 (USDT-USD)'}})
        expect(line(start + 60).rates).toEqual({binance: {USDT: '1.0000000 (USDTUSD)'}, okx: {USDT: '0.9000000 (USDT-USD)'}})
    })

    test('an exchange whose market list cannot be loaded does not affect the other', async () => {
        const first = stubBinance(['USDTUSD', 'BTCUSDT'])
        const second = stubOkx([], okxRate)
        second.provider.__loadMarkets.mockRejectedValue(new RequestError('www.okx.com', {status: 400}))
        const matrix = await getPriceData(['BTC'], {sources: ['binance', 'okx']})
        await settled(first)
        await settled(second)
        expect(bySource(matrix, 'binance')).toEqual(binanceFigures)
        //no candle of the failed exchange has any amount
        expect(bySource(matrix, 'okx')).toEqual([[[0n, 0n]], [[0n, 0n]]])
        expect(second.requested).toEqual([])
        expect(line(start).rates).toEqual({binance: {USDT: '0.9500000 (USDTUSD)'}})
    })
})

describe('the market shapes of the exchanges', () => {
    test('one rate market is a leg of two routes and an asset\'s own market, and is requested once', async () => {
        const klines = {...okx, 'USDT-USD': [okxKline(start, '500', '475', true), okxKline(start + 60, '500', '475', true)]}
        const {requested} = stubOkx(['BTC-USDT', 'EURC-USDC', 'USDC-USDT', 'USDT-USD'], klines)
        const matrix = await getPriceData(['BTC', 'EURC', 'USDT'], {sources: ['okx'], conversionSteps: 2})
        expect(requested).toEqual(['USDT-USD', 'USDC-USDT', 'BTC-USDT', 'EURC-USDC'])
        //BTC: 2 BTC for 200,000 USDT at 0.95 is 190,000 dollars; then 1 BTC for 100,000 USDT is 95,000 dollars.
        //EURC: 120 USDC at 0.95 USDT at 0.95 dollars is 108.3 dollars for 100 EURC, in both minutes.
        //USDT: its own market is priced in dollars, so it is reported as it is: 475 dollars for 500 USDT
        expect(figures(matrix)).toEqual([
            [[[1900000000000n, 20000000n]], [[1083000000n, 1000000000n]], [[4750000000n, 5000000000n]]],
            [[[950000000000n, 10000000n]], [[1083000000n, 1000000000n]], [[4750000000n, 5000000000n]]]
        ])
    })

    test('USDT in two steps goes through USDC, cross market first', async () => {
        //1,000 USDT for 1,200 USDC; 500 USDC for 475 dollars: a USDT is worth 1.2 * 0.95 = 1.14 dollars
        const klines = {
            'BTC-USDT': okx['BTC-USDT'],
            'USDT-USDC': [okxKline(start, '1000', '1200', true), okxKline(start + 60, '1000', '1200', true)],
            'USDC-USD': [okxKline(start, '500', '475', true), okxKline(start + 60, '500', '475', true)]
        }
        const {requested} = stubOkx(['BTC-USDT', 'USDT-USDC', 'USDC-USD'], klines)
        const matrix = await getPriceData(['BTC'], {sources: ['okx'], conversionSteps: 2})
        expect(requested).toEqual(['USDT-USDC', 'USDC-USD', 'BTC-USDT'])
        //2 BTC for 200,000 USDT is 228,000 dollars; 1 BTC for 100,000 USDT is 114,000 dollars
        expect(figures(matrix)).toEqual([[[[2280000000000n, 20000000n]]], [[[1140000000000n, 10000000n]]]])
    })

    test('combine converts a USDT market and a USDC market, each with its own coin\'s rate, before the sum', async () => {
        const klines = {
            ...binance,
            USDCUSD: [binanceKline(start, '1000', '900'), binanceKline(start + 60, '1000', '900')],
            BTCUSDC: [binanceKline(start, '1', '100000'), binanceKline(start + 60, '1', '100000')]
        }
        stubBinance(['USDTUSD', 'USDCUSD', 'BTCUSDT', 'BTCUSDC', 'BTCUSD'], klines)
        const matrix = await getPriceData(['BTC'], {sources: ['binance'], marketMode: 'combine'})
        //minute 1: 2 BTC for 200,000 USDT at 0.95 is 190,000 dollars; 1 BTC for 100,000 USDC at 0.90 is 90,000 dollars;
        //0.25 BTC for 25 dollars: 280,025 dollars for 3.25 BTC
        //minute 2: 1 BTC for 100,000 USDT at 1 is 100,000 dollars; 1 BTC for 100,000 USDC at 0.90 is 90,000 dollars;
        //no trade in dollars: 190,000 dollars for 2 BTC
        expect(figures(matrix)).toEqual([[[[2800250000000n, 32500000n]]], [[[1900000000000n, 20000000n]]]])
    })
})

describe('the most recent rate', () => {
    //USDT has no trade at start; its last trade before that, 12 minutes earlier, is 1,000 USDT for 950 dollars. BTC is as
    //in the other tests: 2 BTC for 200,000 USDT, then 1 BTC for 100,000 USDT
    const silent = {...binance, USDTUSD: [binanceKline(start - 720, '1000', '950'), binanceKline(start + 60, '1000', '1000')]}
    const line = (level, ts) => console[level].mock.calls.map(call => call[0]).find(entry => entry?.msg === 'Dollar conversion' && entry.ts === ts)

    test('a minute without a trade on the rate market uses the most recent rate', async () => {
        stubBinance(['USDTUSD', 'BTCUSDT'], silent)
        const matrix = await getPriceData(['BTC'], {sources: ['binance']})
        //200,000 USDT at 0.95 from 12 minutes before is 190,000 dollars; then 100,000 USDT at the minute's own 1
        expect(volumes(matrix)).toEqual([1900000000000n, 1000000000000n])
        expect(coins(matrix)).toEqual([20000000n, 10000000n])
        expect(line('info', start)).toEqual({msg: 'Dollar conversion', ts: start, rates: {binance: {USDT: '0.9500000 (USDTUSD, 12 min old)'}}})
        expect(line('info', start + 60).rates).toEqual({binance: {USDT: '1.0000000 (USDTUSD)'}})
        expect(line('warn', start)).toBeUndefined()
    })

    test('a rate market is asked for the 15 minutes before as well, an asset market is not', async () => {
        const {windows} = stubBinance(['USDTUSD', 'BTCUSDT'], silent)
        await getPriceData(['BTC'], {sources: ['binance']})
        expect(windows).toEqual([{symbol: 'USDTUSD', from: start - 900, count: 17}, {symbol: 'BTCUSDT', from: start, count: 2}])
        //both markets of a rate in two steps
        const okxRequests = stubOkx(['EURC-USDC', 'USDC-USDT', 'USDT-USD'])
        const matrix = await getPriceData(['EURC'], {sources: ['okx'], conversionSteps: 2})
        expect(okxRequests.windows).toEqual([
            {symbol: 'USDC-USDT', from: start - 900, count: 17},
            {symbol: 'USDT-USD', from: start - 900, count: 17},
            {symbol: 'EURC-USDC', from: start, count: 2}
        ])
        expect(volumes(matrix)).toEqual([1140000000n, 1140000000n])
    })

    test('with longer candles the look-back is the candles that fit into 15 minutes', async () => {
        for (const [period, lookbackCandles] of [[300, 3], [420, 2], [3600, 0]]) {
            const {windows} = stubBinance(['USDTUSD', 'BTCUSDT'], silent)
            await new ExchangesPriceProvider().getPriceData({assets: ['BTC'], baseAsset: 'USD', from: start, period, count: 2, options: {batchSize: 0, batchDelay: 0, timeout: 100, sources: ['binance']}})
            expect(windows).toEqual([
                {symbol: 'USDTUSD', from: start - lookbackCandles * period, count: 2 + lookbackCandles},
                {symbol: 'BTCUSDT', from: start, count: 2}
            ])
        }
    })

    //BTC from Binance, two candles of `period` seconds from start
    const fetchPeriod = period => new ExchangesPriceProvider().getPriceData({assets: ['BTC'], baseAsset: 'USD', from: start, period, count: 2, options: {batchSize: 0, batchDelay: 0, timeout: 100, sources: ['binance']}})

    test.each([[0], [-60], [-300], [90], [NaN], ['300']])('a period of %p is refused and nothing is requested', async period => {
        const exchange = stubBinance(['USDTUSD', 'BTCUSDT'], silent)
        await expect(fetchPeriod(period)).rejects.toThrow('Timeframe should be a positive whole number of minutes')
        expect(exchange.requested).toEqual([])
        expect(exchange.provider.__loadMarkets).not.toHaveBeenCalled()
    })

    test('five-minute candles still work, and the rate market is asked for the 3 candles before as well', async () => {
        //as in the other tests, five minutes apart: 2 BTC for 200,000 USDT at 0.95, then 1 BTC for 100,000 USDT at 1
        const {windows} = stubBinance(['USDTUSD', 'BTCUSDT'], {
            USDTUSD: [binanceKline(start, '1000', '950'), binanceKline(start + 300, '1000', '1000')],
            BTCUSDT: [binanceKline(start, '2', '200000'), binanceKline(start + 300, '1', '100000')]
        })
        const matrix = await fetchPeriod(300)
        //3 five-minute candles fit into 15 minutes: 900 seconds earlier, 3 candles more
        expect(windows).toEqual([{symbol: 'USDTUSD', from: start - 900, count: 5}, {symbol: 'BTCUSDT', from: start, count: 2}])
        expect(matrix.map(slot => slot[0][0].ts)).toEqual([start, start + 300])
        expect(volumes(matrix)).toEqual([1900000000000n, 1000000000000n])
        expect(coins(matrix)).toEqual([20000000n, 10000000n])
    })

    test.each([['first'], ['combine']])('USDT asked for as an asset reports only the minutes asked for, in %s mode', async marketMode => {
        const {requested} = stubBinance(['USDTUSD', 'BTCUSDT'], silent)
        const matrix = await getPriceData(['BTC', 'USDT'], {sources: ['binance'], marketMode})
        expect(requested).toEqual(['USDTUSD', 'BTCUSDT'])
        //no trade at start is no sample; the earlier minutes are not handed on
        expect(matrix.map(slot => slot[1].map(trade => trade.ts))).toEqual([[start], [start + 60]])
        expect(volumes(matrix, 1)).toEqual([0n, 10000000000n])
        expect(coins(matrix, 1)).toEqual([0n, 10000000000n])
        expect(volumes(matrix, 0)).toEqual([1900000000000n, 1000000000000n])
    })

    test('USDT asked for as an asset keeps its slots when its request fails', async () => {
        const exchange = stubBinance(['USDTUSD', 'BTCUSDT', 'ETHUSD'], {...silent, USDTUSD: new RequestError('api.binance.com', {status: 400})})
        const matrix = await getPriceData(['BTC', 'USDT', 'ETH'], {sources: ['binance']})
        await settled(exchange)
        //BTC is blank, its rate failed; USDT is blank as a failed market, one candle per minute asked for
        const blank = [[[start, 0n, 0n]], [[start + 60, 0n, 0n]]]
        expect(matrix.map(slot => slot[0].map(trade => [trade.ts, trade.volume, trade.quoteVolume]))).toEqual(blank)
        expect(matrix.map(slot => slot[1].map(trade => [trade.ts, trade.volume, trade.quoteVolume]))).toEqual(blank)
        expect(volumes(matrix, 2)).toEqual([30000000000n, 30000000000n])
    })

    test('no trade for more than 15 minutes: counted as dollars', async () => {
        //the exchange would not send a minute before the first one asked for; the connector leaves it out if it did
        stubBinance(['USDTUSD', 'BTCUSDT'], {...silent, USDTUSD: [binanceKline(start - 960, '1000', '950'), binanceKline(start + 60, '1000', '1000')]})
        const matrix = await getPriceData(['BTC'], {sources: ['binance']})
        expect(volumes(matrix)).toEqual([2000000000000n, 1000000000000n])
        expect(line('info', start).rates).toEqual({binance: {USDT: 'no trade (USDTUSD)'}})
    })

    test('a backfill gives each minute the same figure as a fetch of that minute alone', async () => {
        const minute = n => start + n * 60
        //USDT trades 70 minutes before the first minute and in minute 11; BTC trades 1 BTC for 100,000 USDT every minute
        const klines = {
            USDTUSD: [binanceKline(minute(-70), '1000', '900'), binanceKline(minute(11), '1000', '950')],
            BTCUSDT: Array.from({length: 15}, (_, n) => binanceKline(minute(n), '1', '100000'))
        }
        const fetch = (from, count) => {
            stubBinance(['USDTUSD', 'BTCUSDT'], klines)
            return new ExchangesPriceProvider().getPriceData({assets: ['BTC'], baseAsset: 'USD', from, period: 60, count, options: {batchSize: 0, batchDelay: 0, timeout: 100, sources: ['binance']}})
        }
        const backfill = volumes(await fetch(start, 15))
        //minutes 0 to 10: the trade 70 minutes back is too old, so 100,000 dollars; from minute 11 on, 95,000 dollars
        expect(backfill).toEqual([...Array(11).fill(1000000000000n), ...Array(4).fill(950000000000n)])
        const single = []
        for (let n = 0; n < 15; n++)
            single.push(...volumes(await fetch(minute(n), 1)))
        expect(single).toEqual(backfill)
    })

    test('steps 0 asks for nothing more', async () => {
        const {windows} = stubBinance(['USDTUSD', 'BTCUSDT'], silent)
        const matrix = await getPriceData(['BTC'], {sources: ['binance'], conversionSteps: 0})
        expect(windows).toEqual([{symbol: 'BTCUSDT', from: start, count: 2}])
        expect(volumes(matrix)).toEqual([2000000000000n, 1000000000000n])
    })
})

describe('a rate market that is not tradable', () => {
    test('1. not tradable: counted as dollars in every minute of the fetch, asked once', async () => {
        const exchange = stubBinance(['USDTUSD', 'BTCUSDT'], binance, {}, notTradable(['USDTUSD']))
        const matrix = await getPriceData(['BTC'], {sources: ['binance']})
        expect(volumes(matrix)).toEqual([2000000000000n, 1000000000000n])
        expect(coins(matrix)).toEqual([20000000n, 10000000n])
        expect(exchange.statusRequested).toEqual(['USDTUSD'])
        expect(exchange.provider.isMarketTradable).toHaveBeenCalledWith('USDTUSD', 100)
        expect(exchange.requested).toEqual(['USDTUSD', 'BTCUSDT'])
    })

    test('2. tradable: converted as before', async () => {
        const exchange = stubBinance(['USDTUSD', 'BTCUSDT'])
        const matrix = await getPriceData(['BTC'], {sources: ['binance']})
        expect(volumes(matrix)).toEqual([1900000000000n, 1000000000000n])
        expect(exchange.statusRequested).toEqual(['USDTUSD'])
    })

    test('3. no answer: converted as before, with a warning', async () => {
        const exchange = stubBinance(['USDTUSD', 'BTCUSDT'], binance, {}, () => {
            throw new RequestError('api.binance.com', {status: 500})
        })
        const matrix = await getPriceData(['BTC'], {sources: ['binance']})
        expect(volumes(matrix)).toEqual([1900000000000n, 1000000000000n])
        expect(console.warn).toHaveBeenCalledWith('Failed to get the market status of USDTUSD from binance: Request to api.binance.com failed: HTTP 500')
        expect(exchange.statusRequested).toEqual(['USDTUSD'])
    })

    test.each([[{USDTUSD: 30}, 0], [{}, 30]])('4. a market the exchange removed is counted as dollars, not blank, whichever answers first', async (delays, statusDelay) => {
        const removed = {...binance, USDTUSD: new RequestError('api.binance.com', {status: 400})}
        const status = async symbol => {
            await new Promise(resolve => setTimeout(resolve, statusDelay))
            return symbol !== 'USDTUSD'
        }
        const exchange = stubBinance(['USDTUSD', 'BTCUSDT', 'ETHUSD'], removed, delays, status)
        const matrix = await getPriceData(['BTC', 'ETH'], {sources: ['binance'], batchSize: 1, batchDelay: 50})
        expect(volumes(matrix, 0)).toEqual([2000000000000n, 1000000000000n])
        expect(volumes(matrix, 1)).toEqual([30000000000n, 30000000000n])
        expect(exchange.requested).toEqual(['USDTUSD', 'BTCUSDT', 'ETHUSD'])
    })

    test('5. USDT asked for as an asset is reported as it is', async () => {
        stubBinance(['USDTUSD', 'BTCUSDT'], binance, {}, notTradable(['USDTUSD']))
        const matrix = await getPriceData(['BTC', 'USDT'], {sources: ['binance']})
        expect(volumes(matrix, 1)).toEqual([9500000000n, 10000000000n])
        expect(volumes(matrix, 0)).toEqual([2000000000000n, 1000000000000n])
    })

    test('6. nothing is asked with steps 0 or when nothing is converted', async () => {
        let exchange = stubBinance(['USDTUSD', 'BTCUSDT'])
        await getPriceData(['BTC'], {sources: ['binance'], conversionSteps: 0})
        expect(exchange.statusRequested).toEqual([])
        exchange = stubBinance(['USDTUSD', 'BTCUSD'])
        await getPriceData(['BTC'], {sources: ['binance']})
        expect(exchange.statusRequested).toEqual([])
    })

    test('7. two steps: one market of the route that is not tradable is enough', async () => {
        const exchange = stubOkx(['EURC-USDC', 'USDC-USDT', 'USDT-USD'], okx, notTradable(['USDT-USD']))
        const matrix = await getPriceData(['EURC'], {sources: ['okx'], conversionSteps: 2})
        expect(volumes(matrix)).toEqual([1200000000n, 1200000000n])
        expect([...exchange.statusRequested].sort()).toEqual(['USDC-USDT', 'USDT-USD'])
    })

    test('8. a status request still running at the limit leaves its pairs blank and delivers the rest', async () => {
        const slow = async () => {
            await new Promise(resolve => setTimeout(resolve, 400))
            return true
        }
        const exchange = stubBinance(['USDTUSD', 'BTCUSDT', 'ETHUSD'], binance, {}, slow)
        const matrix = await getPriceData(['BTC', 'ETH'], {sources: ['binance'], deadline: 150})
        await settled(exchange)
        await statusSettled(exchange)
        expect(volumes(matrix, 0)).toEqual([0n, 0n])
        expect(volumes(matrix, 1)).toEqual([30000000000n, 30000000000n])
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('1 of 2 pairs from binance'))
    })

    //one lane, its starts 30 ms apart: USDC-USDT, then USDT-USD, then EURC-USDC. USDT-USD's status answers before
    //EURC-USDC starts (0 ms) or after it (100 ms)
    test.each([[0, false], [100, true]])('8a. two steps, the other market failed: counted as dollars whichever answers first (status after %p ms)', async (statusDelay, eurcFirst) => {
        const failed = {...okx, 'USDC-USDT': new RequestError('www.okx.com', {status: 400})}
        let eurcRequested
        //called during the fetch, once `exchange` is set
        const status = async symbol => {
            if (symbol !== 'USDT-USD')
                return true
            await new Promise(resolve => setTimeout(resolve, statusDelay))
            eurcRequested = exchange.requested.includes('EURC-USDC')
            return false
        }
        const exchange = stubOkx(['EURC-USDC', 'USDC-USDT', 'USDT-USD'], failed, status)
        const matrix = await getPriceData(['EURC'], {sources: ['okx'], conversionSteps: 2, batchSize: 1, batchDelay: 30})
        expect(volumes(matrix)).toEqual([1200000000n, 1200000000n])
        expect(exchange.requested).toEqual(['USDC-USDT', 'USDT-USD', 'EURC-USDC'])
        //the order really happened
        expect(eurcRequested).toBe(eurcFirst)
    })

    test('10. a status warning that cannot be written is still no answer: converted as before, without waiting for the limit', async () => {
        const exchange = stubBinance(['USDTUSD', 'BTCUSDT'], binance, {}, () => {
            throw new RequestError('api.binance.com', {status: 500})
        })
        //the status warning throws; every other line is written as before
        console.warn.mockImplementation(line => {
            if (String(line).startsWith('Failed to get the market status'))
                throw new Error('log failed')
        })
        try {
            const began = Date.now()
            const matrix = await getPriceData(['BTC'], {sources: ['binance'], deadline: 2000})
            expect(volumes(matrix)).toEqual([1900000000000n, 1000000000000n])
            expect(Date.now() - began).toBeLessThan(1000)
            expect(exchange.statusRequested).toEqual(['USDTUSD'])
        } finally {
            console.warn.mockImplementation(() => {})
        }
    })
})

describe('the log line of the dollar conversion', () => {
    const line = (level, ts) => console[level].mock.calls.map(call => call[0]).find(entry => entry?.msg === 'Dollar conversion' && entry.ts === ts)
    test('one line per minute with each exchange\'s rate', async () => {
        stubBinance(['USDTUSD', 'BTCUSDT'])
        await getPriceData(['BTC'], {sources: ['binance']})
        expect(line('info', start)).toEqual({msg: 'Dollar conversion', ts: start, rates: {binance: {USDT: '0.9500000 (USDTUSD)'}}})
        expect(line('info', start + 60).rates.binance.USDT).toBe('1.0000000 (USDTUSD)')
    })
    test('a rate in two steps names both markets', async () => {
        stubOkx(['EURC-USDC', 'USDC-USDT', 'USDT-USD'])
        await getPriceData(['EURC'], {sources: ['okx'], conversionSteps: 2})
        expect(line('info', start).rates).toEqual({okx: {USDC: '0.9500000 (USDC-USDT, USDT-USD)'}})
    })
    test('no rate market and no trade are information', async () => {
        stubBinance(['BTCUSDT'])
        await getPriceData(['BTC'], {sources: ['binance']})
        expect(line('info', start).rates.binance.USDT).toBe('no rate market')
        console.info.mockClear()
        stubBinance(['USDTUSD', 'BTCUSDT'], {...binance, USDTUSD: [binanceKline(start, '0', '0'), binanceKline(start + 60, '1000', '950')]})
        await getPriceData(['BTC'], {sources: ['binance']})
        expect(line('info', start).rates.binance.USDT).toBe('no trade (USDTUSD)')
        expect(line('warn', start)).toBeUndefined()
    })
    test('a failed rate request is a warning', async () => {
        stubBinance(['USDTUSD', 'BTCUSDT', 'ETHUSD'], {...binance, USDTUSD: new RequestError('api.binance.com', {status: 400})})
        await getPriceData(['BTC', 'ETH'], {sources: ['binance'], batchSize: 1, batchDelay: 50})
        expect(line('warn', start).rates.binance.USDT).toBe('blank (USDTUSD)')
        expect(line('info', start)).toBeUndefined()
    })
    test('a rate request still running at the limit is logged as blank', async () => {
        const exchange = stubBinance(['USDTUSD', 'BTCUSDT', 'ETHUSD'], binance, {USDTUSD: 400})
        await getPriceData(['BTC', 'ETH'], {sources: ['binance'], deadline: 150})
        await settled(exchange)
        expect(line('warn', start).rates.binance.USDT).toBe('blank (USDTUSD)')
    })
    test('9. a rate market that is not tradable is a warning that names the market', async () => {
        stubBinance(['USDTUSD', 'BTCUSDT'], binance, {}, notTradable(['USDTUSD']))
        await getPriceData(['BTC'], {sources: ['binance']})
        expect(line('warn', start)).toEqual({msg: 'Dollar conversion', ts: start, rates: {binance: {USDT: 'not tradable (USDTUSD)'}}})
        expect(line('warn', start + 60).rates.binance.USDT).toBe('not tradable (USDTUSD)')
        expect(line('info', start)).toBeUndefined()
    })
    test('a failure of the line costs no figure', async () => {
        stubBinance(['USDTUSD', 'BTCUSDT'])
        console.info.mockImplementationOnce(() => {
            throw new Error('log failed')
        })
        const matrix = await getPriceData(['BTC'], {sources: ['binance']})
        expect(volumes(matrix)).toEqual([1900000000000n, 1000000000000n])
        expect(console.warn).toHaveBeenCalledWith('Dollar conversion line failed: log failed')
        //the other minute's line is still written
        expect(line('info', start + 60).rates.binance.USDT).toBe('1.0000000 (USDTUSD)')
    })
    test('nothing to convert, no line', async () => {
        stubBinance(['USDTUSD', 'BTCUSDT'])
        await getPriceData(['BTC'], {sources: ['binance'], conversionSteps: 0})
        expect(line('info', start)).toBeUndefined()
        expect(line('warn', start)).toBeUndefined()
        stubBinance(['USDTUSD', 'BTCUSD'])
        await getPriceData(['BTC'], {sources: ['binance']})
        expect(line('info', start)).toBeUndefined()
        expect(line('warn', start)).toBeUndefined()
    })
})
