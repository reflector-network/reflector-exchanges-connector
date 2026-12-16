/*eslint-disable no-undef */
const http = require('http')
const net = require('net')
const PriceProviderBase = require('../src/providers/price-provider-base')
const RequestError = require('../src/providers/request-error')
const {createFetchRoutes, isRouteBroken, runOnRoute} = require('../src/route-context')

class TestProvider extends PriceProviderBase {
    name = 'test'
}

const target = 'http://exchange.test/data'
const host = 'exchange.test'
const sockets = new Set()
let okStatus = 200
let ok
let hang
let gwOk
let gwHang
let gwRefuse
const hits = {ok: 0, hang: 0}

function listen(handler) {
    const server = http.createServer(handler)
    server.on('connection', socket => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
    })
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)))
}

async function closedPort() {
    const server = net.createServer()
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const {port} = server.address()
    await new Promise(resolve => server.close(resolve))
    return port
}

beforeAll(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'debug').mockImplementation(() => {})
    ok = await listen((req, res) => {
        hits.ok++
        res.writeHead(okStatus, {'content-type': 'application/json'})
        res.end(JSON.stringify({via: 'ok'}))
    })
    hang = await listen(() => {
        hits.hang++
    })
    gwOk = `http://127.0.0.1:${ok.address().port}`
    gwHang = `http://127.0.0.1:${hang.address().port}`
    gwRefuse = `http://127.0.0.1:${await closedPort()}`
})

afterAll(async () => {
    for (const socket of sockets)
        socket.destroy()
    await Promise.all([ok, hang].map(server => new Promise(resolve => server.close(resolve))))
    PriceProviderBase.setGateway(null)
    jest.restoreAllMocks()
})

beforeEach(() => {
    okStatus = 200
    hits.ok = 0
    hits.hang = 0
    PriceProviderBase.setGateway([gwOk, gwHang, gwRefuse], 'k', false)
})

afterEach(() => {
    PriceProviderBase.setGateway(null)
})

const call = (routes, preferred) => runOnRoute(routes, preferred, () => new TestProvider().__makeRequest(target, {timeout: 200}))

describe('route breaker', () => {
    test('a hanging gateway is broken for the host and takes no more requests in the fetch', async () => {
        const routes = createFetchRoutes()
        const first = await call(routes, gwHang)
        expect(first.data.via).toBe('ok')
        expect(routes.broken.has(`${gwHang}|${host}`)).toBe(true)
        expect(hits.hang).toBe(1)
        await call(routes, gwHang)
        expect(hits.hang).toBe(1)
    })

    test('a refused connection breaks the gateway after one refusal', async () => {
        const routes = createFetchRoutes()
        const answer = await call(routes, gwRefuse)
        expect(answer.data.via).toBe('ok')
        expect(routes.broken.has(`${gwRefuse}|${host}`)).toBe(true)
    })

    test.each([429, 503])('status %i from the exchange does not break the gateway', async status => {
        //the walk goes on after a retryable status, so the gateway is alone here to show that it stays unbroken
        PriceProviderBase.setGateway([gwOk], 'k', false)
        okStatus = status
        const routes = createFetchRoutes()
        await expect(call(routes, gwOk)).rejects.toThrow(RequestError)
        expect(routes.broken.size).toBe(0)
        okStatus = 200
        hits.ok = 0
        const answer = await call(routes, gwOk)
        expect(answer.data.via).toBe('ok')
        expect(hits.ok).toBe(1)
        expect(hits.hang).toBe(0)
    })

    test('with every route broken the call fails with the no-route code and goes nowhere', async () => {
        const routes = createFetchRoutes()
        for (const gateway of [gwOk, gwHang, gwRefuse])
            routes.broken.add(`${gateway}|${host}`)
        await expect(call(routes, gwOk)).rejects.toMatchObject({code: RequestError.noRouteCode})
        expect(hits.ok + hits.hang).toBe(0)
    })

    test('a broken route is never used and direct is not tried when gateways are configured', async () => {
        const routes = createFetchRoutes()
        routes.broken.add(`${gwOk}|${host}`)
        routes.broken.add(`${gwHang}|${host}`)
        routes.broken.add(`${gwRefuse}|${host}`)
        await expect(call(routes, undefined)).rejects.toMatchObject({code: RequestError.noRouteCode})
    })

    test('a new fetch tries the gateway again', async () => {
        await call(createFetchRoutes(), gwHang)
        expect(hits.hang).toBe(1)
        await call(createFetchRoutes(), gwHang)
        expect(hits.hang).toBe(2)
    })

    test('a walk skips a gateway that another request of the fetch broke while the walk ran', async () => {
        //request A waits on its first gateway while request B breaks the next gateway on A's walk
        PriceProviderBase.setGateway([gwRefuse, gwHang, gwOk], 'k', false)
        const routes = createFetchRoutes()
        const sent = []
        let failA = null
        jest.spyOn(PriceProviderBase, 'sendRequest').mockImplementation((url, options, gatewayUrl) => {
            sent.push(gatewayUrl)
            if (gatewayUrl === gwRefuse && !failA)
                return new Promise((resolve, reject) => {
                    failA = () => reject(new RequestError(host, {code: 'ECONNABORTED'}))
                })
            if (gatewayUrl === gwHang)
                return Promise.reject(new RequestError(host, {code: 'ECONNABORTED'}))
            return Promise.resolve({data: {via: gatewayUrl === gwOk ? 'ok' : 'other'}})
        })
        try {
            const a = call(routes, gwRefuse) //walks gwRefuse, gwHang, gwOk
            await call(routes, gwHang) //breaks gwHang, then is answered by the next gateway
            expect(routes.broken.has(`${gwHang}|${host}`)).toBe(true)
            failA()
            expect((await a).data.via).toBe('ok')
            expect(sent.filter(route => route === gwHang)).toHaveLength(1)
        } finally {
            PriceProviderBase.sendRequest.mockRestore()
        }
    })

    test('outside a context the rotation is as before', async () => {
        const provider = new TestProvider()
        const first = await provider.__makeRequest(target, {timeout: 200})
        expect(first.data.via).toBe('ok')
        expect(PriceProviderBase.getRoutes(target)).toHaveLength(3)
    })
})

describe('RequestError.breaksRoute', () => {
    test.each(['ERR_CANCELED', 'ECONNABORTED', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ERR_INVALID_URL',
        RequestError.unsignedCode, 'CERT_HAS_EXPIRED'])('code %s breaks a route', code => {
        expect(RequestError.breaksRoute(new RequestError('h', {code}))).toBe(true)
    })

    test('407 breaks a route, other statuses do not', () => {
        expect(RequestError.breaksRoute(new RequestError('h', {status: 407}))).toBe(true)
        for (const status of [404, 429, 500, 502, 503, 504])
            expect(RequestError.breaksRoute(new RequestError('h', {status, code: 'ECONNRESET'}))).toBe(false)
    })

    test('an unknown code does not', () => {
        expect(RequestError.breaksRoute(new RequestError('h', {code: 'ERR_BAD_RESPONSE'}))).toBe(false)
    })
})

describe('isRouteBroken', () => {
    test('compares the whole gateway, never a prefix, and never breaks direct', () => {
        const routes = createFetchRoutes()
        routes.broken.add(`http://gw.test/a|x|${host}`)
        expect(isRouteBroken(routes, 'http://gw.test/a|x')).toBe(true)
        expect(isRouteBroken(routes, 'http://gw.test/a')).toBe(false)
        expect(isRouteBroken(routes, 'http://gw.test/a|')).toBe(false)
        expect(isRouteBroken(routes, undefined)).toBe(false)
    })
})

describe('getConfiguredRoutes', () => {
    test('no gateways', () => {
        PriceProviderBase.setGateway(null)
        expect(PriceProviderBase.getConfiguredRoutes()).toEqual([undefined])
    })

    test('fail closed', () => {
        PriceProviderBase.setGateway(['not a url'], 'k', false)
        expect(PriceProviderBase.getConfiguredRoutes()).toEqual([])
    })

    test('config order, direct last', () => {
        PriceProviderBase.setGateway([gwOk, gwHang], 'k', true)
        expect(PriceProviderBase.getConfiguredRoutes()).toEqual([gwOk, gwHang, undefined])
    })
})
