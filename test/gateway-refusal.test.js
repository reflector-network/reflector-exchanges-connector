/*eslint-disable no-undef */
const http = require('http')
const PriceProviderBase = require('../src/providers/price-provider-base')
const RequestError = require('../src/providers/request-error')

class TestProvider extends PriceProviderBase {
    name = 'test'
}

const provider = new TestProvider()
const servers = []

/**
 * @param {number} status - status the gateway answers every request with
 * @returns {Promise<{url: string, hits: number}>} a gateway on a free loopback port
 */
async function startGateway(status) {
    const gateway = {hits: 0}
    const server = http.createServer((req, res) => {
        gateway.hits++
        res.writeHead(status, {'content-type': 'application/json'})
        res.end(JSON.stringify(status === 200 ? {via: 'gateway'} : {error: 'Request validation failed'}))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    gateway.url = `http://127.0.0.1:${server.address().port}`
    return gateway
}

beforeAll(() => {
    jest.spyOn(console, 'debug').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
    PriceProviderBase.setGateway(null)
    jest.restoreAllMocks()
    jest.spyOn(console, 'debug').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
})

afterAll(async () => {
    for (const server of servers) {
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
    }
    jest.restoreAllMocks()
})

describe('a gateway that cannot be used is a broken route, not an answer from the upstream', () => {
    test('a gateway that refuses the key is passed over for the next one', async () => {
        const refusing = await startGateway(407)
        const working = await startGateway(200)
        PriceProviderBase.setGateway([refusing.url, working.url], 'key')
        const response = await provider.__makeRequest('https://upstream.example/ok')
        expect(response.data).toEqual({via: 'gateway'})
        expect(refusing.hits).toBe(1)
        expect(working.hits).toBe(1)
    })

    test('when every gateway refuses the key, each is asked once and the failure is not worth repeating', async () => {
        const first = await startGateway(407)
        const second = await startGateway(407)
        PriceProviderBase.setGateway([first.url, second.url], 'key')
        const error = await provider.__makeRequest('https://upstream.example/ok').catch(e => e)
        expect(error).toBeInstanceOf(RequestError)
        expect(error.status).toBe(407)
        expect(error.retryable).toBe(false) //so the caller's attempts do not walk the gateways again
        expect(first.hits).toBe(1)
        expect(second.hits).toBe(1)
    })

    test('a gateway whose certificate fails is passed over for the next one', async () => {
        const working = await startGateway(200)
        PriceProviderBase.setGateway(['https://expired.gateway.example', working.url], 'key')
        const sendRequest = PriceProviderBase.sendRequest
        jest.spyOn(PriceProviderBase, 'sendRequest').mockImplementation((url, options, gatewayUrl) => {
            if (gatewayUrl === 'https://expired.gateway.example')
                return Promise.reject(new RequestError('upstream.example', {code: 'CERT_HAS_EXPIRED'}))
            return sendRequest(url, options, gatewayUrl)
        })
        const response = await provider.__makeRequest('https://upstream.example/ok')
        expect(response.data).toEqual({via: 'gateway'})
        expect(working.hits).toBe(1)
    })

    test('a certificate failure of the upstream itself, on a direct request, stays final', async () => {
        jest.spyOn(PriceProviderBase, 'sendRequest')
            .mockRejectedValue(new RequestError('upstream.example', {code: 'CERT_HAS_EXPIRED'}))
        const error = await provider.__makeRequest('https://upstream.example/ok').catch(e => e)
        expect(error.code).toBe('CERT_HAS_EXPIRED')
        expect(error.retryable).toBe(false)
        expect(PriceProviderBase.sendRequest).toHaveBeenCalledTimes(1)
    })

    test('isCertificateError knows the TLS certificate codes and nothing else', () => {
        for (const code of ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED',
            'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID'])
            expect(RequestError.isCertificateError(code)).toBe(true)
        for (const code of ['ECONNRESET', 'ERR_BAD_RESPONSE', 'ERR_INVALID_URL', undefined, null])
            expect(RequestError.isCertificateError(code)).toBe(false)
    })
})
