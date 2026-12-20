/*eslint-disable no-undef */
const http = require('http')
const PriceProviderBase = require('../src/providers/price-provider-base')
const BybitPriceProvider = require('../src/providers/bybit-price-provider')
const {createFetchRoutes, isRouteBroken, runOnRoute} = require('../src/route-context')

const url = 'https://api.bybit.com/v5/market/kline?category=spot&symbol=BTCUSDT'
const rateLimit = {retCode: 10006, retMsg: 'Too many visits. Exceeded the API Rate Limit.', result: {}}
const invalidRequest = {retCode: 10001, retMsg: 'Invalid period!', result: {}}
const klines = {retCode: 0, retMsg: 'OK', result: {list: []}}

const gateways = []

async function startGateway() {
    const gateway = {answer: klines, hits: 0}
    gateway.server = http.createServer((req, res) => {
        gateway.hits++
        res.writeHead(200, {'content-type': 'application/json', connection: 'close'})
        res.end(JSON.stringify(gateway.answer))
    })
    await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve))
    gateway.url = `http://127.0.0.1:${gateway.server.address().port}`
    gateways.push(gateway)
}

const request = (routes = createFetchRoutes()) => runOnRoute(routes, gateways[0].url, () => new BybitPriceProvider().__makeRequest(url, {timeout: 1000}))

beforeAll(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    await startGateway()
    await startGateway()
})

afterAll(async () => {
    await Promise.all(gateways.map(({server}) => new Promise(resolve => server.close(resolve))))
    PriceProviderBase.setGateway(null)
    jest.restoreAllMocks()
})

beforeEach(() => {
    for (const gateway of gateways) {
        gateway.answer = klines
        gateway.hits = 0
    }
    PriceProviderBase.setGateway(gateways.map(g => g.url), 'k', false)
})

describe('Bybit answers 200 with its rate limit code', () => {
    test('the request goes on to the next gateway at once', async () => {
        gateways[0].answer = rateLimit
        const response = await request()
        expect(response.data).toEqual(klines)
        expect(gateways.map(g => g.hits)).toEqual([1, 1])
    })

    test('the gateway stays in use for the rest of the fetch', async () => {
        gateways[0].answer = rateLimit
        const routes = createFetchRoutes()
        await request(routes)
        expect(isRouteBroken(routes, gateways[0].url)).toBe(false)
    })

    test('when every gateway gets it, the request fails like an HTTP 429, which is retried', async () => {
        gateways.forEach(gateway => {
            gateway.answer = rateLimit
        })
        await expect(request()).rejects.toMatchObject({name: 'RequestError', host: 'api.bybit.com', status: 429, retryable: true})
        expect(gateways.map(g => g.hits)).toEqual([1, 1])
    })

    test('any other code is final and reaches the provider as it is', async () => {
        gateways[0].answer = invalidRequest
        const response = await request()
        expect(response.data).toEqual(invalidRequest)
        expect(gateways.map(g => g.hits)).toEqual([1, 0])
    })
})
