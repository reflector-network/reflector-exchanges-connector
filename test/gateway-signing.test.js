/*eslint-disable no-undef */
const http = require('http')
const crypto = require('crypto')
const PriceProviderBase = require('../src/providers/price-provider-base')
const RequestError = require('../src/providers/request-error')

class TestProvider extends PriceProviderBase {
    name = 'test'
}

const provider = new TestProvider()
const servers = []

//the gateway's side of the protocol, written out here on its own so the connector has to agree with the protocol and
//not with a helper it shares with the test
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const mac = (key, lines) => crypto.createHmac('sha256', key).update(lines.join('\n')).digest('base64')

/**
 * @param {http.Server} server - server to start on a free loopback port
 * @param {string} [prefix] - base path a reverse proxy in front strips
 * @returns {Promise<string>} the server's url
 */
async function listen(server, prefix = '') {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    return `http://127.0.0.1:${server.address().port}${prefix}`
}

/**
 * A gateway that accepts only signed requests and signs its answers. The path of the requested upstream url picks
 * what it does with the answer.
 * @param {{key: string, prefix: string, delayMs: number}} [options] - `key` checks the request signatures and signs the
 * answers; `prefix` is a base path a reverse proxy in front strips; `delayMs` holds every answer back that long
 * @returns {Promise<{url: string, hits: number, seen: object[]}>}
 */
async function startGateway({key = 'key-2', prefix = '', delayMs = 0} = {}) {
    const gateway = {hits: 0, seen: []}
    const server = http.createServer((req, res) => {
        gateway.hits++
        gateway.seen.push(req.headers)
        const path = req.url.slice(prefix.length)
        const {'x-gateway-timestamp': timestamp, 'x-gateway-nonce': nonce, 'x-gateway-content-sha256': bodyHash,
            'x-gateway-signature': signature} = req.headers
        const valid = signature === mac(key, ['v1', timestamp, nonce, req.method, path, bodyHash])
            && bodyHash === sha256('') && Math.abs(Date.now() - Number(timestamp)) < 120000
            && Buffer.from(nonce || '', 'base64').length === 16
        if (!valid) {
            res.writeHead(407, {'content-type': 'application/json'})
            return res.end('{"error":"Request validation failed"}')
        }
        const upstream = new URL(new URL(path, 'http://gateway').searchParams.get('url'))
        let status = 200
        let body = JSON.stringify({via: 'gateway', upstream: upstream.pathname + upstream.search})
        let sent = null
        let signed = true
        switch (upstream.pathname) {
            case '/missing':
                status = 404
                break
            case '/busy':
                status = 503
                break
            case '/made-up-404': //an answer put in the gateway's place by someone on the path
                status = 404
                signed = false
                break
            case '/altered': //the gateway's answer, changed on the way
                sent = body.replace('gateway', 'changed')
                break
            case '/text':
                body = 'not json'
                break
            case '/bom':
                body = '﻿' + body
                break
            default:
        }
        const headers = {'content-type': 'application/json'}
        if (signed)
            headers['x-gateway-signature'] = mac(key, ['v1-response', signature, status, sha256(body)])
        setTimeout(() => {
            res.writeHead(status, headers)
            res.end(sent ?? body)
        }, delayMs)
    })
    gateway.url = await listen(server, prefix)
    return gateway
}

/**
 * A gateway as it was before signed requests: it checks the key in `x-gateway-validation` and answers without a
 * signature.
 * @param {string} [key] - the key it expects; without one it accepts every request
 * @returns {Promise<{url: string, hits: number, seen: object[]}>}
 */
async function startPlainGateway(key) {
    const gateway = {hits: 0, seen: []}
    const server = http.createServer((req, res) => {
        gateway.hits++
        gateway.seen.push(req.headers)
        if (key !== undefined && req.headers['x-gateway-validation'] !== key) {
            res.writeHead(407, {'content-type': 'application/json'})
            return res.end('{"error":"Request validation failed"}')
        }
        res.writeHead(200, {'content-type': 'application/json'})
        res.end('{"via":"plain"}')
    })
    gateway.url = await listen(server)
    return gateway
}

beforeEach(() => {
    jest.spyOn(console, 'debug').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
    PriceProviderBase.setGateway(null)
    jest.restoreAllMocks()
})

afterAll(async () => {
    for (const server of servers) {
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
    }
})

describe('signed gateway requests', () => {
    test('setGateway reports whether it took a signing list', () => {
        const urls = ['http://203.0.114.1:8080']
        expect(PriceProviderBase.setGateway(urls, 'key-1')).toBe(false)
        expect(PriceProviderBase.setGateway(urls, 'key-1', false, {key: 'key-2', urls: []})).toBe(true)
        expect(PriceProviderBase.setGateway(urls, 'key-1', false, {key: '', urls})).toBe(false)
        expect(PriceProviderBase.setGateway(urls, 'key-1', false, {key: 'key-2'})).toBe(false)
        expect(PriceProviderBase.setGateway(urls, 'key-1', false, true)).toBe(false)
    })

    test('a signed request proves the key without sending it, and the verified answer is what a direct request gives', async () => {
        const gateway = await startGateway()
        PriceProviderBase.setGateway([gateway.url], 'key-1', false, {key: 'key-2', urls: [gateway.url]})
        const response = await provider.__makeRequest('https://upstream.example/ok?symbol=BTCUSDT')
        expect(response.data).toEqual({via: 'gateway', upstream: '/ok?symbol=BTCUSDT'})
        expect(response.status).toBe(200)
        const [headers] = gateway.seen
        expect(headers['x-gateway-validation']).toBeUndefined()
        expect(JSON.stringify(headers)).not.toContain('key-1')
        expect(JSON.stringify(headers)).not.toContain('key-2')
    })

    test('a gateway of the signing list gets a signature and no key; any other gateway gets key 1 and no signature', async () => {
        const signing = await startGateway({key: 'key-2'})
        const plain = await startPlainGateway('key-1')
        PriceProviderBase.setGateway([signing.url, plain.url], 'key-1', false, {key: 'key-2', urls: [signing.url]})
        for (let i = 0; i < 4; i++)
            await provider.__makeRequest(`http://exchange.example/data?i=${i}`)
        expect(signing.hits).toBe(2)
        expect(plain.hits).toBe(2)
        for (const headers of signing.seen) {
            expect(headers['x-gateway-signature']).toBeDefined()
            expect(headers['x-gateway-validation']).toBeUndefined()
        }
        for (const headers of plain.seen) {
            expect(headers['x-gateway-validation']).toBe('key-1')
            expect(headers['x-gateway-signature']).toBeUndefined()
        }
        expect(JSON.stringify([...signing.seen, ...plain.seen])).not.toContain('key-2')
    })

    test('an old gateway still on the signing list refuses, and the next gateway answers', async () => {
        //the rotation per host puts the first gateway first here: the test above left it on the second
        const old = await startPlainGateway('key-1')
        const signing = await startGateway({key: 'key-2'})
        PriceProviderBase.setGateway([old.url, signing.url], 'key-1', false, {key: 'key-2', urls: [old.url, signing.url]})
        const response = await provider.__makeRequest('http://exchange.example/data')
        expect(response.data.via).toBe('gateway')
        expect(old.hits).toBe(1)
        expect(old.seen[0]['x-gateway-validation']).toBeUndefined()
    })

    test('an unsigned 200 is a broken route on the signing list and an answer off it', async () => {
        const open = await startPlainGateway(undefined) //checks nothing, like a 1.0.7 gateway without a key
        PriceProviderBase.setGateway([open.url], 'key-1', false, {key: 'key-2', urls: [open.url]})
        await expect(provider.__makeRequest('http://exchange.example/data'))
            .rejects.toMatchObject({code: RequestError.unsignedCode, retryable: false})
        PriceProviderBase.setGateway([open.url], 'key-1', false, {key: 'key-2', urls: []})
        expect((await provider.__makeRequest('http://exchange.example/data')).data.via).toBe('plain')
    })

    test('a url of the signing list that is not a gateway is ignored, and nothing goes direct', async () => {
        PriceProviderBase.setGateway([null], 'key-1', false, {key: 'key-2', urls: ['http://203.0.114.9:8080']})
        await expect(provider.__makeRequest('http://exchange.example/data')).rejects.toMatchObject({code: RequestError.noRouteCode})
    })

    test('a failure over an unparseable gateway of the signing list is a RequestError that names no url', async () => {
        //bypass setGateway so the request itself has to survive an entry setGateway would have rejected
        const unparseable = 'http://user:TOPSECRET@'
        PriceProviderBase.setGateway(['http://203.0.114.1:8080'], 'key-1', false, {key: 'key-2', urls: [unparseable]})
        PriceProviderBase.gatewayUrls = [unparseable]
        const error = await provider.__makeRequest('http://exchange.example/data').catch(e => e)
        expect(error).toBeInstanceOf(RequestError)
        expect(error.code).toBe('ERR_INVALID_URL')
        expect(JSON.stringify({...error, message: error.message})).not.toContain('TOPSECRET')
        expect(JSON.stringify(console.warn.mock.calls)).not.toContain('TOPSECRET')
    })

    test('an answer is verified with the key its request was signed with, also when the list changes meanwhile', async () => {
        const signing = await startGateway({key: 'key-2', delayMs: 200})
        PriceProviderBase.setGateway([signing.url], 'key-1', false, {key: 'key-2', urls: [signing.url]})
        const pending = provider.__makeRequest('http://exchange.example/data')
        PriceProviderBase.setGateway([signing.url], 'key-1', false, {key: 'other-key', urls: [signing.url]})
        expect((await pending).data.via).toBe('gateway')
    })

    test('the signed path is the one the client sends, whatever the url parser re-encodes', async () => {
        const gateway = await startGateway()
        PriceProviderBase.setGateway([gateway.url], 'key-1', false, {key: 'key-2', urls: [gateway.url]})
        const response = await provider.__makeRequest("https://upstream.example/o'brien (1)?pair=BTC USD")
        expect(response.data.upstream).toBe("/o'brien%20(1)?pair=BTC%20USD")
    })

    test('a gateway behind a base path is signed for the path below it', async () => {
        const gateway = await startGateway({prefix: '/proxied/gateway-1'})
        PriceProviderBase.setGateway([gateway.url], 'key-1', false, {key: 'key-2', urls: [gateway.url]})
        expect((await provider.__makeRequest('https://upstream.example/ok')).data.via).toBe('gateway')
    })

    test('a body that is not JSON comes back as text, and a byte-order mark is dropped, as on a direct request', async () => {
        const gateway = await startGateway()
        PriceProviderBase.setGateway([gateway.url], 'key-1', false, {key: 'key-2', urls: [gateway.url]})
        expect((await provider.__makeRequest('https://upstream.example/text')).data).toBe('not json')
        expect((await provider.__makeRequest('https://upstream.example/bom')).data).toEqual({via: 'gateway', upstream: '/bom'})
    })

    test('a signed error answer counts as the answer: a 404 is final, a 503 moves on', async () => {
        const first = await startGateway()
        const second = await startGateway()
        PriceProviderBase.setGateway([first.url, second.url], 'key-1', false, {key: 'key-2', urls: [first.url, second.url]})
        const missing = await provider.__makeRequest('https://upstream.example/missing').catch(e => e)
        expect(missing).toBeInstanceOf(RequestError)
        expect(missing.status).toBe(404)
        expect(first.hits + second.hits).toBe(1)
        const busy = await provider.__makeRequest('https://upstream.example/busy').catch(e => e)
        expect(busy.status).toBe(503)
        expect(first.hits + second.hits).toBe(3)
    })

    test('an answer without a valid signature is a broken route, whatever its status', async () => {
        for (const path of ['/made-up-404', '/altered']) {
            const first = await startGateway()
            const second = await startGateway({key: 'another key'}) //answers 407, unsigned
            PriceProviderBase.setGateway([first.url, second.url], 'key-1', false, {key: 'key-2', urls: [first.url, second.url]})
            const error = await provider.__makeRequest(`https://upstream.example${path}`).catch(e => e)
            expect(error).toBeInstanceOf(RequestError)
            expect(error.code).toBe('ERR_GATEWAY_SIGNATURE')
            expect(error.status).toBeNull()
            expect(error.retryable).toBe(false) //the caller's attempts must not walk every gateway again
            expect(first.hits).toBe(1)
            expect(second.hits).toBe(1) //the walk went on to the next gateway
        }
    })

    test('the next gateway answers when the first one cannot be verified', async () => {
        //the rotation per host puts the first gateway first here: the tests above left it on the second
        const wrongKey = await startGateway({key: 'another key'})
        const working = await startGateway()
        PriceProviderBase.setGateway([wrongKey.url, working.url], 'key-1', false, {key: 'key-2', urls: [wrongKey.url, working.url]})
        const response = await provider.__makeRequest('https://upstream.example/ok')
        expect(response.data.via).toBe('gateway')
        expect(wrongKey.hits).toBe(1)
        expect(working.hits).toBe(1)
    })
})
