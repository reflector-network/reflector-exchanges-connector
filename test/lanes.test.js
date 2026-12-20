/*eslint-disable no-undef */
const http = require('http')
const net = require('net')
const ExchangesPriceProvider = require('../src')
const PriceProviderBase = require('../src/providers/price-provider-base')

//timestamp of the first candle every call asks for, in seconds
const start = 1700000000
const batchDelay = 100
//Windows timers can fire up to a tick early, so spacing is checked with a small margin
const margin = 20
const [binance] = ExchangesPriceProvider.providers.filter(p => p.name === 'binance')
const sendRequest = PriceProviderBase.sendRequest
const servers = []
const sockets = new Set()

/**
 * @param {number} ms - delay in milliseconds
 * @returns {Promise<void>}
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Binance klines for a klines url: USDTUSD trades 1,000 USDT for 950 dollars, every other market 2 coins for 200.
 * @param {string} url - the exchange url of the request
 * @returns {any[]}
 */
function klinesFor(url) {
    const params = new URL(url).searchParams
    const startTime = Number(params.get('startTime'))
    const [volume, quoteVolume] = params.get('symbol') === 'USDTUSD' ? ['1000', '950'] : ['2', '200']
    return Array.from({length: Number(params.get('limit'))}, (_, i) => [startTime + i * 60000, '1', '1', '1', '1', volume, 0, quoteVolume])
}

/**
 * A local gateway in front of a stub exchange that answers Binance klines.
 * @param {('ok'|'hang')} mode - answer, or accept the request and never answer
 * @param {{delay: (number|Function), statuses: Object<string, number>}} [options] - milliseconds before the answer, or a
 * function of the symbol that gives them; the HTTP status to answer for a symbol in place of klines
 * @returns {Promise<{url: string, hits: number}>}
 */
async function startGateway(mode, {delay = 0, statuses = {}} = {}) {
    const gateway = {hits: 0}
    const server = http.createServer((req, res) => {
        gateway.hits++
        if (mode === 'hang')
            return
        const target = new URL(req.url, 'http://127.0.0.1').searchParams.get('url')
        const symbol = new URL(target).searchParams.get('symbol')
        setTimeout(() => {
            if (statuses[symbol]) {
                res.writeHead(statuses[symbol])
                return res.end()
            }
            res.writeHead(200, {'content-type': 'application/json'})
            res.end(JSON.stringify(klinesFor(target)))
        }, typeof delay === 'function' ? delay(symbol) : delay)
    })
    server.on('connection', socket => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    gateway.url = `http://127.0.0.1:${server.address().port}`
    return gateway
}

/**
 * @returns {Promise<string>} the url of a gateway that refuses every connection
 */
async function refusingGateway() {
    const server = net.createServer()
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const {port} = server.address()
    await new Promise(resolve => server.close(resolve))
    return `http://127.0.0.1:${port}`
}

//every request the connector sends, with its route and the time it started
let sends = []
let inFlight = 0
let maxInFlight = 0
//how long the direct route takes to answer
let directDelay = 0

/**
 * @param {string[]} assets - asset names
 * @param {object} [options] - fetch options over the defaults of these tests
 * @returns {Promise<AggregatedTradeData>} two one-minute slots from `start`, priced in USD, from Binance
 */
function fetch(assets, options = {}) {
    return new ExchangesPriceProvider().getPriceData({
        assets,
        baseAsset: 'USD',
        from: start,
        period: 60,
        count: 2,
        options: {sources: ['binance'], batchSize: 3, batchDelay, timeout: 300, conversionSteps: 0, ...options}
    })
}

/**
 * @param {number} count - number of assets
 * @param {string} [prefix] - first letters of their names
 * @returns {string[]} asset names, each with a USDT market on Binance
 */
function assetNames(count, prefix = 'A') {
    return Array.from({length: count}, (_, i) => `${prefix}${i}`)
}

/**
 * @param {string[]} names - asset names
 * @returns {string[]} their USDT markets
 */
function marketsOf(names) {
    return names.map(name => `${name.toUpperCase()}USDT`)
}

/**
 * @param {AggregatedTradeData} matrix - fetch result
 * @returns {BigInt[]} the volume of Binance's candle of each pair in each minute
 */
function volumes(matrix) {
    return matrix.flatMap(slot => slot.map(trades => trades[0].volume))
}

/**
 * @param {string|undefined} route - gateway url, undefined for direct
 * @returns {number[]} the start times of the requests sent through the route
 */
function startsOn(route) {
    return sends.filter(send => send.route === route).map(send => send.at)
}

/**
 * @param {number[]} times - start times in order
 * @returns {number} the shortest time between two of them; Infinity for fewer than two
 */
function closest(times) {
    let gap = Infinity
    for (let i = 1; i < times.length; i++)
        gap = Math.min(gap, times[i] - times[i - 1])
    return gap
}

/**
 * @returns {string[]} the texts and messages of every warning written
 */
function warnings() {
    return console.warn.mock.calls.map(([line]) => (typeof line === 'string' ? line : line?.msg))
}

beforeEach(() => {
    for (const level of ['debug', 'info', 'warn', 'error'])
        jest.spyOn(console, level).mockImplementation(() => {})
    sends = []
    inFlight = 0
    maxInFlight = 0
    directDelay = 0
    jest.spyOn(PriceProviderBase, 'sendRequest').mockImplementation(async (url, options, gatewayUrl) => {
        sends.push({route: gatewayUrl, symbol: new URL(url).searchParams.get('symbol'), at: Date.now()})
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        try {
            if (gatewayUrl === undefined) { //the direct route never reaches the network here
                await sleep(directDelay)
                return {data: klinesFor(url)}
            }
            return await sendRequest(url, options, gatewayUrl)
        } finally {
            inFlight--
        }
    })
    jest.spyOn(binance, 'isMarketTradable').mockResolvedValue(true)
})

afterEach(() => {
    PriceProviderBase.setGateway(null)
    jest.restoreAllMocks()
})

afterAll(async () => {
    for (const socket of sockets)
        socket.destroy()
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
})

/**
 * Gives Binance a market list, loaded through no request.
 * @param {string[]} markets - the exchange's markets
 * @returns {void}
 */
function listMarkets(markets) {
    binance.markets = []
    binance.cachedMarkets = {}
    jest.spyOn(binance, '__loadMarkets').mockResolvedValue(markets)
}

describe('lanes', () => {
    test('one hanging gateway out of three holds back only the request it holds', async () => {
        const assets = assetNames(18)
        listMarkets(marketsOf(assets))
        const [first, hanging, third] = [await startGateway('ok'), await startGateway('hang'), await startGateway('ok')]
        PriceProviderBase.setGateway([first.url, hanging.url, third.url], 'k', false)
        const began = Date.now()
        const matrix = await fetch(assets)
        const elapsed = Date.now() - began
        expect(volumes(matrix).every(volume => volume > 0n)).toBe(true)
        expect(elapsed).toBeLessThan(2000)
        expect(hanging.hits).toBe(1)
        expect(warnings()).not.toContainEqual(expect.stringContaining('did not answer'))
    })

    test('a gateway that refuses connections gets one request', async () => {
        const assets = assetNames(9)
        listMarkets(marketsOf(assets))
        const refusing = await refusingGateway()
        const [first, third] = [await startGateway('ok'), await startGateway('ok')]
        PriceProviderBase.setGateway([first.url, refusing, third.url], 'k', false)
        const matrix = await fetch(assets)
        expect(volumes(matrix).every(volume => volume > 0n)).toBe(true)
        expect(startsOn(refusing)).toHaveLength(1)
    })

    test('with two gateways out of three hanging every pair still comes through the working one', async () => {
        const assets = assetNames(18)
        listMarkets(marketsOf(assets))
        const [working, hanging1, hanging2] = [await startGateway('ok'), await startGateway('hang'), await startGateway('hang')]
        PriceProviderBase.setGateway([working.url, hanging1.url, hanging2.url], 'k', false)
        const matrix = await fetch(assets, {deadline: 5000})
        expect(volumes(matrix).every(volume => volume > 0n)).toBe(true)
        expect(hanging1.hits).toBe(1)
        expect(hanging2.hits).toBe(1)
        expect(warnings()).not.toContainEqual(expect.stringContaining('did not answer'))
    })

    test('starts on one gateway stay batchDelay apart and no more requests run than there are lanes', async () => {
        const assets = assetNames(15)
        listMarkets(marketsOf(assets))
        const gateways = [await startGateway('ok', {delay: 20}), await startGateway('ok', {delay: 150}), await startGateway('ok', {delay: 250})]
        PriceProviderBase.setGateway(gateways.map(gateway => gateway.url), 'k', false)
        const matrix = await fetch(assets)
        expect(volumes(matrix).every(volume => volume > 0n)).toBe(true)
        for (const gateway of gateways) {
            expect(startsOn(gateway.url).length).toBeGreaterThan(0)
            expect(closest(startsOn(gateway.url))).toBeGreaterThanOrEqual(batchDelay - margin)
        }
        expect(maxInFlight).toBeLessThanOrEqual(3)
        //the fast gateway is not held back by the slow ones
        expect(startsOn(gateways[0].url).length).toBeGreaterThan(startsOn(gateways[2].url).length)
    })

    test('two calls that overlap keep the distance on each gateway', async () => {
        const first = assetNames(9, 'A')
        const second = assetNames(9, 'B')
        listMarkets(marketsOf([...first, ...second]))
        const gateways = [await startGateway('ok'), await startGateway('ok'), await startGateway('ok')]
        PriceProviderBase.setGateway(gateways.map(gateway => gateway.url), 'k', false)
        const [one, two] = await Promise.all([fetch(first), fetch(second)])
        expect([...volumes(one), ...volumes(two)].every(volume => volume > 0n)).toBe(true)
        for (const gateway of gateways)
            expect(closest(startsOn(gateway.url))).toBeGreaterThanOrEqual(batchDelay - margin)
    })

    test('an unusable url takes no lane, so two lanes never share a gateway', async () => {
        const assets = assetNames(8)
        listMarkets(marketsOf(assets))
        const gateways = [await startGateway('ok'), await startGateway('ok')]
        PriceProviderBase.setGateway([gateways[0].url, 'not a url', gateways[1].url], 'k', false)
        const matrix = await fetch(assets, {batchSize: 3})
        expect(volumes(matrix).every(volume => volume > 0n)).toBe(true)
        expect(new Set(sends.map(send => send.route))).toEqual(new Set(gateways.map(gateway => gateway.url)))
        for (const gateway of gateways)
            expect(closest(startsOn(gateway.url))).toBeGreaterThanOrEqual(batchDelay - margin)
    })

    test('a new call uses the gateway that hung in the previous call', async () => {
        const assets = assetNames(3)
        listMarkets(marketsOf(assets))
        const [first, hanging, third] = [await startGateway('ok'), await startGateway('hang'), await startGateway('ok')]
        PriceProviderBase.setGateway([first.url, hanging.url, third.url], 'k', false)
        await fetch(assets)
        expect(hanging.hits).toBe(1)
        const matrix = await fetch(assets)
        expect(hanging.hits).toBe(2)
        expect(volumes(matrix).every(volume => volume > 0n)).toBe(true)
    })

    test('a 429 and a 500 from the exchange through a working gateway leave the gateway in use', async () => {
        listMarkets(['XUSDT', 'YUSDT', 'BTCUSDT', 'ETHUSDT'])
        const gateway = await startGateway('ok', {statuses: {XUSDT: 429, YUSDT: 500}})
        PriceProviderBase.setGateway([gateway.url], 'k', false)
        const matrix = await fetch(['X', 'Y', 'BTC', 'ETH'], {batchSize: 1, batchDelay: 20})
        //X and Y failed after their retries; BTC and ETH still went through the same gateway
        const answered = [false, false, true, true]
        expect(matrix.map(slot => slot.map(trades => trades[0].volume > 0n))).toEqual([answered, answered])
        expect(gateway.hits).toBe(8)
        expect(warnings()).not.toContain('Every gateway failed for the exchange; requests not sent')
    })

    test('when every gateway refuses, each pair gets the candles of a failed request, with one warning', async () => {
        const assets = assetNames(6)
        listMarkets(marketsOf(assets))
        const refusing = [await refusingGateway(), await refusingGateway(), await refusingGateway()]
        PriceProviderBase.setGateway(refusing, 'k', false)
        const matrix = await fetch(assets)
        expect(matrix.map(slot => slot.map(trades => trades.length))).toEqual([Array(6).fill(1), Array(6).fill(1)])
        expect(volumes(matrix).every(volume => volume === 0n)).toBe(true)
        const everyFailed = console.warn.mock.calls.filter(([line]) => line?.msg === 'Every gateway failed for the exchange; requests not sent')
        expect(everyFailed).toEqual([[{msg: 'Every gateway failed for the exchange; requests not sent', exchange: 'binance', requests: expect.any(Number)}]])
        expect(everyFailed[0][0].requests).toBeGreaterThan(0)
        expect(warnings()).not.toContainEqual(expect.stringContaining('did not answer'))
    })

    test('a lane whose gateways refuse moves to the direct route useCurrentProvider chose, which had no lane', async () => {
        const assets = assetNames(6)
        listMarkets(marketsOf(assets))
        const refusing = [await refusingGateway(), await refusingGateway()]
        PriceProviderBase.setGateway(refusing, 'k', true)
        const matrix = await fetch(assets, {batchSize: 2})
        expect(volumes(matrix).every(volume => volume > 0n)).toBe(true)
        expect(warnings()).not.toContain('Every gateway failed for the exchange; requests not sent')
        expect(sends.filter(send => send.route === undefined).length).toBeGreaterThanOrEqual(6)
    })

    test('a single lane moves off a refusing gateway to the next one in config order', async () => {
        const assets = assetNames(6)
        listMarkets(marketsOf(assets))
        const refusing = await refusingGateway()
        const [second, third] = [await startGateway('ok'), await startGateway('ok')]
        PriceProviderBase.setGateway([refusing, second.url, third.url], 'k', false)
        const matrix = await fetch(assets, {batchSize: 1})
        expect(volumes(matrix).every(volume => volume > 0n)).toBe(true)
        expect(startsOn(refusing)).toHaveLength(1)
        //the first request walked on to the second gateway, unpaced; then the lane carries on there, at its pace. the
        //third gateway is never needed
        expect(startsOn(second.url)).toHaveLength(6)
        expect(closest(startsOn(second.url).slice(1))).toBeGreaterThanOrEqual(batchDelay - margin)
        expect(third.hits).toBe(0)
        expect(warnings()).not.toContain('Every gateway failed for the exchange; requests not sent')
    })

    test('a single lane that has tried every gateway stops, and the rest fail with one warning', async () => {
        const assets = assetNames(6)
        listMarkets(marketsOf(assets))
        PriceProviderBase.setGateway([await refusingGateway(), await refusingGateway(), await refusingGateway()], 'k', false)
        const matrix = await fetch(assets, {batchSize: 1})
        expect(matrix.map(slot => slot.map(trades => trades.length))).toEqual([Array(6).fill(1), Array(6).fill(1)])
        expect(volumes(matrix).every(volume => volume === 0n)).toBe(true)
        const everyFailed = console.warn.mock.calls.filter(([line]) => line?.msg === 'Every gateway failed for the exchange; requests not sent')
        expect(everyFailed).toEqual([[{msg: 'Every gateway failed for the exchange; requests not sent', exchange: 'binance', requests: 5}]])
        expect(warnings()).not.toContainEqual(expect.stringContaining('did not answer'))
    })

    test('no gateways: batchSize lanes, all direct', async () => {
        const assets = assetNames(6)
        listMarkets(marketsOf(assets))
        directDelay = 50
        const matrix = await fetch(assets, {batchDelay: 0})
        expect(volumes(matrix).every(volume => volume > 0n)).toBe(true)
        expect(sends).toHaveLength(6)
        expect(sends.every(send => send.route === undefined)).toBe(true)
        expect(maxInFlight).toBe(3)
    })

    test('no gateways: each lane has a start slot of its own, so batchSize requests start per batchDelay', async () => {
        const assets = assetNames(6)
        listMarkets(marketsOf(assets))
        await sleep(batchDelay + 50) //the slots left over from the test before
        const matrix = await fetch(assets)
        expect(volumes(matrix).every(volume => volume > 0n)).toBe(true)
        const starts = startsOn(undefined)
        expect(starts).toHaveLength(6)
        const [first] = starts
        expect(starts.slice(0, 3).every(at => at - first < 50)).toBe(true)
        expect(starts.slice(3).every(at => at - first >= batchDelay - margin)).toBe(true)
    })

    test('no gateways: lane i of one call and lane i of an overlapping call share lane i\'s slot', async () => {
        const first = assetNames(3, 'A')
        const second = assetNames(3, 'B')
        listMarkets(marketsOf([...first, ...second]))
        await sleep(batchDelay + 50) //the slots left over from the test before
        const [one, two] = await Promise.all([fetch(first), fetch(second)])
        expect([...volumes(one), ...volumes(two)].every(volume => volume > 0n)).toBe(true)
        const starts = startsOn(undefined).sort((a, b) => a - b)
        expect(starts).toHaveLength(6)
        expect(starts.slice(0, 3).every(at => at - starts[0] < 50)).toBe(true)
        expect(starts.slice(3).every(at => at - starts[0] >= batchDelay - margin)).toBe(true)
    })

    test('useCurrentProvider: the direct route has a lane of its own when batchSize leaves room for it', async () => {
        const assets = assetNames(6)
        listMarkets(marketsOf(assets))
        const gateways = [await startGateway('ok'), await startGateway('ok')]
        PriceProviderBase.setGateway(gateways.map(gateway => gateway.url), 'k', true)
        const matrix = await fetch(assets, {batchSize: 3})
        expect(volumes(matrix).every(volume => volume > 0n)).toBe(true)
        expect(new Set(sends.map(send => send.route))).toEqual(new Set([...gateways.map(gateway => gateway.url), undefined]))
        //two lanes: one per gateway, in config order; the direct route is walked only when both fail
        sends = []
        await fetch(assets, {batchSize: 2})
        expect(new Set(sends.map(send => send.route))).toEqual(new Set(gateways.map(gateway => gateway.url)))
    })

    test('the rate market goes first, and a slow rate request holds back only the pairs it converts', async () => {
        listMarkets(['USDTUSD', 'BTCUSDT', 'ETHUSD', 'SOLUSD'])
        const gateway = await startGateway('ok', {delay: symbol => (symbol === 'USDTUSD' ? 300 : 0)})
        PriceProviderBase.setGateway([gateway.url], 'k', false)
        const matrix = await fetch(['BTC', 'ETH', 'SOL'], {batchSize: 1, timeout: 1000, conversionSteps: 1})
        expect(sends.map(send => send.symbol)).toEqual(['USDTUSD', 'BTCUSDT', 'ETHUSD', 'SOLUSD'])
        const [rate, btc, eth] = sends.map(send => send.at)
        //the lane does not wait for the rate request: the next requests start before it answers
        expect(btc - rate).toBeLessThan(150)
        expect(eth - rate).toBeLessThan(300)
        //BTC is converted with the slow rate: 200 USDT at 0.95; ETH and SOL are priced in dollars
        expect(matrix[0].map(trades => trades[0].volume)).toEqual([1900000000n, 2000000000n, 2000000000n])
    })
})
