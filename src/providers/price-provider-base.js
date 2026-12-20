/*eslint-disable class-methods-use-this */
const https = require('https')
const http = require('http')
const {default: axios} = require('axios')
const TradeData = require('../models/trade-data')
const {routeContext} = require('../route-context')
const RequestError = require('./request-error')
const {signRequest, verifyAnswer, parseBody} = require('./gateway-signature')

//egress limits shared by every request: a total deadline, a body cap, no redirects
const maxDeadline = 10000
const maxBodyBytes = 5 * 1024 * 1024
const defaultAgentOptions = {keepAlive: true, maxSockets: 50, noDelay: true}

//the one asset name with a meaning of its own: each provider says what stands for it (`quoteCurrencies`)
const dollar = 'USD'

//only a 2xx is a success; used for both the client defaults and the per-request options so a provider cannot loosen it
const acceptedStatus = status => status >= 200 && status < 300

const requestedUrls = new Map()

//a dedicated client, so the process-global axios defaults stay untouched and no other package can undo the limits
const client = axios.create({
    httpAgent: new http.Agent(defaultAgentOptions),
    httpsAgent: new https.Agent(defaultAgentOptions),
    maxRedirects: 0,
    maxContentLength: maxBodyBytes,
    maxBodyLength: maxBodyBytes,
    validateStatus: acceptedStatus
})

/**
 * @param {number} index - current index
 * @param {number} length - list length
 * @returns {number}
 */
function getRotatedIndex(index, length) {
    return (index + 1) % length
}

/**
 * @param {string} gatewayUrl - gateway url or undefined for direct
 * @returns {string} host for logs; never throws and never carries credentials
 */
function routeHost(gatewayUrl) {
    if (!gatewayUrl)
        return 'direct'
    try {
        return new URL(gatewayUrl).host
    } catch (e) {
        return 'invalid-gateway'
    }
}

/**
 * Judges one entry of the operator's configured list. The direct route is never judged here: it is not a configured
 * entry, `setGateway` injects it after this filter has run. An `undefined` that arrived from the caller - a literal
 * `[undefined]`, or an array hole the spread turns into one - is therefore rejected like any other non-string
 * instead of being read as the opt-in local host and sending the request direct.
 * @param {any} gatewayUrl - configured gateway entry
 * @returns {string|null} why the entry cannot be used, or null when it can; the entry itself is never echoed back
 */
function gatewayRejectionReason(gatewayUrl) {
    if (typeof gatewayUrl !== 'string') //undefined and null included: neither of them names a route
        return `not-a-string (${typeof gatewayUrl})`
    let parsed
    try {
        parsed = new URL(gatewayUrl)
    } catch (e) {
        return 'unparseable'
    }
    return parsed.host ? null : 'no-host'
}

/**
 * @param {any} gatewayUrl - configured gateway entry
 * @returns {boolean} true when the entry is usable, so an unusable one never reaches the route list
 */
function isUsableGateway(gatewayUrl) {
    return gatewayRejectionReason(gatewayUrl) === null
}

/**
 * @param {any} signing - what the caller passed as the signing list
 * @returns {{key: string, urls: Set<string>}|null} the list as it is kept, or null when the value is not a signing
 * list, so no gateway gets signed requests
 */
function readSigningList(signing) {
    if (!signing || typeof signing !== 'object' || typeof signing.key !== 'string' || signing.key === ''
        || !Array.isArray(signing.urls))
        return null
    return {key: signing.key, urls: new Set(signing.urls)}
}

/**
 * @typedef {Object} Market
 * @property {string} symbol - exchange symbol
 * @property {boolean} inversed - true when the symbol lists the pair's assets in reverse order
 * @property {string} [quote] - the dollar currency the market is priced in (USDT, USDC or USD); set only when the
 * pair's base asset is USD
 */

class PriceProviderBase {
    constructor(apiKey, secret) {
        if (this.constructor === PriceProviderBase)
            throw new Error('PriceProviderBase is an abstract class and cannot be instantiated')
        this.apiKey = apiKey
        this.secret = secret
        this.markets = []
        this.cachedMarkets = {}
    }

    /**
     * Records one of three states in `gatewayUrls`, and only the first of them may issue a direct request.
     * `null` - no gateways configured, so direct is the only route.
     * A non-empty list - at least one usable gateway: every request goes through a gateway, and direct is a route only
     * when `useCurrentProvider` put it in the list.
     * An empty list - gateways configured and none of them usable: no route at all, so requests fail instead of
     * revealing the node ip to the upstream.
     * @param {string|string[]} gatewayConnectionSting - configured gateway urls
     * @param {string} validationKey - value of the x-gateway-validation header
     * @param {boolean} [useCurrentProvider] - route through the local host as well, as one explicitly chosen route;
     * this is the only thing that puts the direct route in the list
     * @param {{key: string, urls: string[]}} [signing] - the gateways that get signed requests, named as in
     * `gatewayConnectionSting`, and the key their requests are signed with. That key is never sent: a request through
     * one of these gateways carries a signature in place of `x-gateway-validation`, and its answer is used only when
     * the gateway signed it with the same key; needs gateways 1.1.0 or later. Every other gateway gets `validationKey`
     * as before. Any other value, `true` included, means no gateway gets signed requests
     * @returns {boolean} whether it took a signing list, so a caller can tell a connector that signs from an older one,
     * which ignores the argument and returns nothing
     */
    static setGateway(gatewayConnectionSting, validationKey, useCurrentProvider, signing) {
        PriceProviderBase.signing = readSigningList(signing)
        const tookSigningList = PriceProviderBase.signing !== null
        if (!gatewayConnectionSting) {
            PriceProviderBase.gatewayUrls = null
            PriceProviderBase.validationKey = null
            return tookSigningList
        }

        if (!Array.isArray(gatewayConnectionSting))
            gatewayConnectionSting = [gatewayConnectionSting]

        const configured = [...gatewayConnectionSting]
        //an empty list is "no gateways configured", not a configuration that failed: reflector-node synthesises
        //{urls: []} the first time a node boots without a gateways.json (src/domain/settings-manager.js:92-96) and
        //hands that straight to setGateway, so fail-closing here would leave every freshly provisioned node unable
        //to fetch any data at all
        if (configured.length === 0) {
            PriceProviderBase.gatewayUrls = null
            PriceProviderBase.validationKey = null
            return tookSigningList
        }
        //an unusable entry would throw out of every log line and break the route walk, so drop it here and never name it
        const proxies = configured.filter(isUsableGateway)

        if (proxies.length === 0) {
            //fail closed: going direct would expose the node ip, which is the one thing the gateways exist to prevent
            const reasons = configured.map((gateway, index) => `#${index}: ${gatewayRejectionReason(gateway)}`)
            console.error({msg: 'Every configured gateway is unusable; requests will fail instead of going direct', configured: configured.length, reasons})
            PriceProviderBase.gatewayUrls = []
            PriceProviderBase.validationKey = null
            return tookSigningList
        }

        if (proxies.length !== configured.length)
            console.warn({msg: 'Ignored unparseable gateway urls', ignored: configured.length - proxies.length, kept: proxies.length})

        //the only undefined that can reach the list: it is added after the configured entries were validated and
        //after the fail-closed return, so a caller-supplied undefined can never pass for the opt-in local host
        if (useCurrentProvider) //add current server as one more chosen route, never as a fall-back
            proxies.unshift(undefined)

        PriceProviderBase.gatewayUrls = proxies
        PriceProviderBase.validationKey = validationKey
        return tookSigningList
    }

    /**
     * The gateways that get signed requests and the key they are signed with, as `setGateway` took them; null when no
     * gateway does.
     * @type {{key: string, urls: Set<string>}|null}
     */
    static signing = null

    static getGatewayUrl(url) {
        const gateways = PriceProviderBase.gatewayUrls
        if (!gateways || gateways.length === 0) //no proxies, or none usable - what that means is getRoutes' decision
            return undefined

        if (gateways.length === 1) //single gateway, no need to rotate
            return gateways[0]

        const host = new URL(url).host
        if (!requestedUrls.has(host)) {//first request to the host. Assign first gateway
            requestedUrls.set(host, 0)
            return gateways[0]
        }
        const index = requestedUrls.get(host)
        const newIndex = getRotatedIndex(index, gateways.length)
        requestedUrls.set(host, newIndex)
        return gateways[newIndex]
    }

    /**
     * Total deadline applied to every request, in milliseconds; a provider's own timeout is capped at it.
     * @type {number}
     */
    static maxDeadline = maxDeadline

    /**
     * Ordered routes for one request, one shape per state of `gatewayUrls`.
     * No gateways configured - a single direct route (`undefined`).
     * Gateways configured - the rotated gateway first, then the remaining configured gateways in order (duplicates
     * preserved, so each configured slot still gets its own attempt). Direct is appended, once and last, only when the
     * list contains it because `useCurrentProvider` opted the local host in, never as a fall-back.
     * Gateways configured and none usable - no routes at all, so the caller fails instead of going direct.
     * @param {string} url - upstream url
     * @returns {Array<string|undefined>}
     */
    static getRoutes(url) {
        const gateways = PriceProviderBase.gatewayUrls
        if (!gateways) //no gateways configured
            return [undefined]
        if (gateways.length === 0) //configured, none usable
            return []
        const first = PriceProviderBase.getGatewayUrl(url)
        const remaining = [...gateways]
        const firstIndex = remaining.indexOf(first)
        if (firstIndex !== -1) //drop the single slot already picked as the rotated first route
            remaining.splice(firstIndex, 1)
        const routes = first !== undefined ? [first] : []
        for (const gateway of remaining) {
            if (gateway !== undefined) //the chosen direct route is appended once below, wherever it sits in the config
                routes.push(gateway)
        }
        if (gateways.includes(undefined)) //useCurrentProvider named the local host as a route; that is a choice, not a fall-back
            routes.push(undefined)
        return routes
    }

    /**
     * The routes the operator configured, in config order: the usable gateways, then direct when `useCurrentProvider`
     * chose it. No gateways configured gives the direct route alone; gateways configured and none usable gives none.
     * @returns {Array<string|undefined>}
     */
    static getConfiguredRoutes() {
        const gateways = PriceProviderBase.gatewayUrls
        if (!gateways)
            return [undefined]
        const routes = gateways.filter(gateway => gateway !== undefined)
        if (gateways.includes(undefined))
            routes.push(undefined)
        return routes
    }

    /**
     * One request over one route.
     * @param {string} url - upstream url
     * @param {any} options - axios request options; `timeout` is capped at `maxDeadline`
     * @param {string} [gatewayUrl] - gateway to route through, or undefined for a direct request
     * @returns {Promise<any>} axios response with a 2xx status
     * @throws {RequestError} on any transport or HTTP failure
     */
    static async sendRequest(url, options, gatewayUrl) {
        let targetHost
        try {
            targetHost = new URL(url).host
        } catch (e) {
            throw new RequestError('invalid-url', {code: 'ERR_INVALID_URL'})
        }
        const requested = Number(options?.timeout)
        const deadline = Math.min(requested > 0 ? requested : maxDeadline, maxDeadline)
        let headers = options?.headers
        let requestUrl = url
        let signingKey = null
        let signed = null
        if (gatewayUrl) {
            requestUrl = `${gatewayUrl}/gateway?url=${encodeURIComponent(url)}`
            //the list is read once per request, so the answer is verified with the key this request is signed with,
            //also when setGateway replaces the list while the request runs
            const signing = PriceProviderBase.signing
            if (signing?.urls.has(gatewayUrl)) {
                let target
                try {
                    //what is signed is the path the client writes on the request line: the parsed form, in which the
                    //url parser has re-encoded some characters, without the base path a proxy in front of the gateway
                    //strips
                    const sent = new URL(requestUrl)
                    const basePath = new URL(gatewayUrl).pathname.replace(/\/+$/, '')
                    target = sent.pathname.slice(basePath.length) + sent.search
                } catch (e) {
                    //the failure an unsigned request over this gateway gets from the client, without the url
                    console.warn({msg: 'Request failed', host: targetHost, route: routeHost(gatewayUrl), status: null, code: 'ERR_INVALID_URL', durationMs: 0})
                    throw new RequestError(targetHost, {code: 'ERR_INVALID_URL'})
                }
                signingKey = signing.key
                signed = signRequest(signingKey, options?.method || 'GET', target)
                headers = {...headers, ...signed}
            } else {
                headers = {...headers, 'x-gateway-validation': PriceProviderBase.validationKey}
            }
        }
        const requestOptions = {
            ...options,
            headers,
            url: requestUrl,
            timeout: deadline,
            signal: options?.signal ? AbortSignal.any([AbortSignal.timeout(deadline), options.signal]) : AbortSignal.timeout(deadline),
            maxRedirects: 0,
            maxContentLength: maxBodyBytes,
            maxBodyLength: maxBodyBytes,
            validateStatus: acceptedStatus
        }
        if (signed) {
            //the answer is verified before its status counts, so every status is let through and the body is read as
            //the bytes the signature was made over
            requestOptions.responseType = 'arraybuffer'
            requestOptions.validateStatus = () => true
        }
        const start = Date.now()
        try {
            const response = await client.request(requestOptions)
            if (signed)
                PriceProviderBase.__acceptSignedAnswer(response, signingKey, signed['x-gateway-signature'])
            const durationMs = Date.now() - start
            if (durationMs > 1000)
                console.debug({msg: 'Slow request', host: targetHost, route: routeHost(gatewayUrl), durationMs})
            return response
        } catch (err) {
            const error = new RequestError(targetHost, {status: err.response?.status, code: err.code})
            console.warn({msg: 'Request failed', host: targetHost, route: routeHost(gatewayUrl), status: error.status, code: error.code, durationMs: Date.now() - start})
            throw error
        }
    }

    /**
     * Turns a gateway's answer to a signed request into what an unsigned request would have produced: the parsed body
     * for a 2xx, the usual failure for any other status. An answer without a valid signature is neither.
     * @param {any} response - axios response with the body as bytes
     * @param {string} key - the key the request was signed with
     * @param {string} requestSignature - the signature the request was sent with
     * @throws {Error} with `code` or `response`, which sendRequest turns into a RequestError
     * @private
     */
    static __acceptSignedAnswer(response, key, requestSignature) {
        const body = Buffer.from(response.data)
        const answerSignature = response.headers['x-gateway-signature']
        if (!verifyAnswer(key, requestSignature, response.status, body, answerSignature))
            throw Object.assign(new Error('Gateway answer is not signed'), {code: RequestError.unsignedCode})
        if (!acceptedStatus(response.status))
            throw Object.assign(new Error(`Request failed with status code ${response.status}`), {response})
        response.data = parseBody(body)
    }

    /**
     * @type {string}
     * @readonly
     */
    name = ''
    /**
     * @type {string}
     * @protected
     */
    apiKey
    /**
     * @type {string}
     * @protected
     */
    secret
    /**
     * @type {number}
     * @readonly
     */
    marketsLoadedAt = 0
    /**
     * Markets resolved per pair name; cleared whenever the market list is reloaded.
     * @type {Object<string, Market[]>}
     * @protected
     */
    cachedMarkets

    /**
     * What stands for the dollar on this exchange, most liquid first: a pair's `USD` is tried as each of them in turn.
     * @type {string[]}
     * @readonly
     */
    quoteCurrencies = []

    /**
     * The exchange's own ticker for an asset, by asset name; an asset without an entry trades under its own name.
     * @type {Object<string, string>}
     * @readonly
     */
    tickers = {}

    /**
     * @param {number} [timeout] - request timeout in milliseconds. Default is 3000ms
     * @returns {Promise<void>}
     */
    async loadMarkets(timeout = 3000) {
        const markets = await this.__loadMarkets(timeout)
        this.cachedMarkets = {} //clear cache
        this.marketsLoadedAt = Date.now() //set timestamp
        this.markets = markets //set markets
    }

    /**
     * @param {number} timeout - request timeout in milliseconds
     * @returns {Promise<Array<string>>} Returns supported symbols
     * @abstract
     * @protected
     */
    __loadMarkets(timeout) { //eslint-disable-line no-unused-vars
        throw new Error('Not implemented')
    }

    /**
     * Asks the exchange whether one market is tradable now. Nothing is remembered: the provider's market list stays as it is.
     * @param {string} symbol - the exchange's own symbol of the market
     * @param {number} [timeout] - request timeout in milliseconds. Default is 3000ms
     * @returns {Promise<boolean>} true when tradable; false when not tradable or the exchange does not have the market;
     * rejects when there was no answer
     */
    isMarketTradable(symbol, timeout = 3000) {
        return this.__isMarketTradable(symbol, timeout)
    }

    /**
     * The default reads the whole market list, for an exchange that cannot be asked about one market. It assigns nothing.
     * An empty list, or one that is not a list, is no answer: the fetch treats an empty list as not loaded too.
     * @param {string} symbol - the exchange's own symbol of the market
     * @param {number} timeout - request timeout in milliseconds
     * @returns {Promise<boolean>}
     * @protected
     */
    async __isMarketTradable(symbol, timeout) {
        const markets = await this.__loadMarkets(timeout)
        if (!Array.isArray(markets) || markets.length === 0)
            throw new Error(`${this.name}: no market list`)
        return markets.includes(symbol)
    }

    /**
     * @param {Pair} pair - pair to get trades data for
     * @param {number} timestamp - timestamp in seconds
     * @param {number} timeframe - timeframe in minutes
     * @param {number} count - number of candles to get
     * @param {number} [timeout] - request timeout in milliseconds. Default is 3000ms
     * @param {Market|null} [market] - market to read, one of `getMarkets(pair)`; null when the exchange has none for the
     * pair; when omitted, the pair's first market
     * @returns {Promise<TradeData[]|null>} Returns TradeData array in ascending order or null if no data
     */
    getTradesData(pair, timestamp, timeframe, count, timeout = 3000, market) {
        if (count < 1)
            throw new Error('Count should be greater than 0')
        if (pair.base.name === pair.quote.name)
            return Array.from({length: count}, (_, i) => new TradeData({
                ts: timestamp + i * timeframe * 60,
                volume: 1,
                quoteVolume: 1,
                inversed: false,
                source: this.name,
                completed: true
            }))
        if (market === undefined)
            market = this.getSymbolInfo(pair)
        if (!market)
            return this.__processKlines([], timestamp, false, timeframe, count)
        return this.__getTradeData(market, timestamp, timeframe, count, timeout)
    }

    /**
     * @param {any[]} klines - klines data in any order; each maps to a TradeData with its own `ts`
     * @param {number} timestamp - first candle timestamp in seconds
     * @param {boolean} inversed - is pair inversed
     * @param {number} timeframe - timeframe in minutes
     * @param {number} count - number of candles to return
     * @returns {TradeData[]} `count` candles in ascending order; a minute without a kline is a zero-volume completed candle
     */
    __processKlines(klines, timestamp, inversed, timeframe, count) {
        const timeframeSeconds = timeframe * 60
        const byTimestamp = new Map()
        for (const kline of klines ?? []) {
            const tradeData = this.__processSingleKline(kline, inversed)
            byTimestamp.set(tradeData.ts, tradeData)
        }
        const tradesData = []
        for (let i = 0; i < count; i++) {
            const ts = timestamp + i * timeframeSeconds
            tradesData.push(byTimestamp.get(ts) ?? new TradeData({
                ts,
                volume: 0,
                quoteVolume: 0,
                inversed,
                source: this.name,
                completed: true
            }))
        }
        return tradesData
    }

    /**
     * @param {any} value - payload part that must be a list of klines
     * @returns {any[]}
     * @protected
     */
    __requireArray(value) {
        if (!Array.isArray(value))
            throw new Error(`${this.name}: unexpected klines payload`)
        return value
    }

    /**
     * @param {any} value - raw numeric field from an exchange payload (number or numeric string)
     * @param {string} field - field name for the error message
     * @returns {number}
     */
    static toNumber(value, field) {
        const number = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN
        if (!Number.isFinite(number) || number < 0)
            throw new Error(`Invalid ${field}: ${String(value)}`)
        return number
    }

    /**
     * Validates an amount the way `toNumber` does but returns the original value, so TradeData parses the exchange's own
     * representation and every node derives the same BigInt.
     * @param {any} value - raw amount
     * @param {string} field - field name for the error message
     * @returns {number|string}
     */
    static validateAmount(value, field) {
        PriceProviderBase.toNumber(value, field)
        return value
    }

    /**
     * @param {Market} market - market to read
     * @param {number} timestamp - timestamp in seconds
     * @param {number} timeframe - timeframe in minutes
     * @param {number} count - number of candles to get
     * @param {number} timeout - request timeout in milliseconds
     * @abstract
     * @protected
     */
    __getTradeData(market, timestamp, timeframe, count, timeout) { //eslint-disable-line no-unused-vars
        throw new Error('Not implemented')
    }

    /**
     * Markets the exchange has for a pair, at most one per quote currency, in `quoteCurrencies` order. An asset is
     * looked up under one name only: its own, or the exchange's ticker for it. `USD` is tried as each quote currency;
     * when the pair's other asset is itself a quote currency (USDT, USDC), as `USD` only, so a dollar stablecoin is
     * priced against dollars and never against another stablecoin. For each quote currency a direct market is
     * preferred over an inverted one. The result is cached until the market list reloads; the list reloads in the same
     * one-hour window on every node, so every node resolves the same markets.
     * @param {Pair} pair - pair to resolve
     * @returns {Market[]}
     */
    getMarkets(pair) {
        const cached = this.cachedMarkets[pair.name]
        if (cached !== undefined)
            return cached
        const base = pair.base.name
        const asset = pair.quote.name
        const markets = []
        const priced = base === dollar
        if (base !== asset) {
            for (const baseName of this.__marketNames(base, asset)) {
                for (const assetName of this.__marketNames(asset, base)) {
                    const direct = this.__formatSymbol(baseName, assetName)
                    const inverted = this.__formatSymbol(assetName, baseName)
                    let market = null
                    if (this.markets.includes(direct))
                        market = {symbol: direct, inversed: false}
                    else if (this.markets.includes(inverted))
                        market = {symbol: inverted, inversed: true}
                    if (!market)
                        continue
                    if (priced)
                        market.quote = baseName
                    markets.push(market)
                }
            }
        }
        return this.cachedMarkets[pair.name] = markets
    }

    /**
     * @param {Pair} pair - pair to get symbol info for
     * @returns {Market|null} the pair's first market
     */
    getSymbolInfo(pair) {
        return this.getMarkets(pair)[0] ?? null
    }

    /**
     * Names are compared exactly as passed, so `usdt` is not `USDT` here, and nothing is normalised. Some providers
     * fold case when they build a symbol, so there a differently cased name still reaches the asset's markets while
     * the rules that go by name do not recognise it: callers pass names in their usual spelling.
     * @param {string} name - one asset of a pair
     * @param {string} other - the pair's other asset
     * @returns {string[]} the names the asset is tried under on this exchange
     * @private
     */
    __marketNames(name, other) {
        if (name !== dollar) //own entries only: a name such as `constructor` must not resolve to an inherited member
            return [Object.hasOwn(this.tickers, name) ? this.tickers[name] : name]
        return this.quoteCurrencies.includes(other) ? [dollar] : this.quoteCurrencies
    }

    /**
     * @param {string} base - name of the market's base side
     * @param {string} quote - name of the market's quote side
     * @returns {string}
     * @protected
     */
    __formatSymbol(base, quote) {
        return `${base.toUpperCase()}${quote.toUpperCase()}`
    }

    /**
     * Whether an answer with a 2xx status carries the exchange's rate limit in its body. Such an answer is handled like
     * an HTTP 429.
     * @param {any} data - response payload
     * @returns {boolean}
     * @protected
     */
    //eslint-disable-next-line no-unused-vars
    __isRateLimited(data) {
        return false
    }

    /**
     * Walks the routes for one request. With gateways configured the walk never ends in a direct request: a direct
     * request would show the node's ip to the upstream, so when every gateway route fails the request fails and the
     * tick loses this provider's data. The direct route is walked only when it is a route in its own right - no
     * gateways configured, or `useCurrentProvider` chose the local host.
     * @param {string} url - request url
     * @param {any} [options] - axios request options
     * @returns {Promise<any>} axios response with a 2xx status
     * @throws {RequestError} the last failure when every route failed, the first deterministic one, or
     * `ERR_NO_GATEWAY` when the gateways are configured and none of them is usable
     * @protected
     */
    async __makeRequest(url, options = {}) {
        let host
        try {
            host = new URL(url).host
        } catch (e) {
            throw new RequestError('invalid-url', {code: 'ERR_INVALID_URL'})
        }
        const context = routeContext.getStore()
        const broken = context?.fetchRoutes.broken
        let routes
        if (context) {
            //inside a fetch: the fetch's preferred route first, then the others in config order, none of them broken
            //for this host; there is no rotation, the fetch's lanes spread the load
            const configured = PriceProviderBase.getConfiguredRoutes()
                .filter(gatewayUrl => gatewayUrl === undefined || !broken.has(`${gatewayUrl}|${host}`))
            const preferred = context.preferredRoute
            routes = configured.includes(preferred) ? [preferred, ...configured.filter(gatewayUrl => gatewayUrl !== preferred)] : configured
            if (routes.length === 0)
                throw new RequestError(host, {code: RequestError.noRouteCode})
        } else {
            routes = PriceProviderBase.getRoutes(url)
        }
        if (routes.length === 0) //fail closed before any transport call; setGateway already logged why
            throw new RequestError(host, {code: RequestError.noRouteCode})
        let lastError = null
        for (const [index, gatewayUrl] of routes.entries()) {
            //a gateway that another request of the fetch broke while this walk ran is skipped as well
            if (index > 0 && broken && gatewayUrl !== undefined && broken.has(`${gatewayUrl}|${host}`))
                continue
            try {
                const response = await PriceProviderBase.sendRequest(url, options, gatewayUrl)
                if (this.__isRateLimited(response.data))
                    throw new RequestError(host, {status: 429})
                return response
            } catch (error) {
                lastError = error
                if (broken && gatewayUrl !== undefined && RequestError.breaksRoute(error))
                    broken.add(`${gatewayUrl}|${host}`)
                //a failure that is about this gateway and says nothing about the upstream is a broken route: the
                //walk goes on instead of ending. ERR_INVALID_URL can only come from composing the gateway url, both
                //urls being parsed before the walk starts. A 407 is the gateway refusing the key: a gateway turns an
                //upstream 407 into 502. A certificate failure is about the gateway, the only TLS peer on this route.
                //An answer to a signed request without a valid signature may not be the gateway's at all.
                //None of these is retryable, so the caller's attempts do not walk the gateways again
                const routeBroken = gatewayUrl !== undefined
                    && (error.code === 'ERR_INVALID_URL' || error.code === RequestError.unsignedCode
                        || error.status === 407 || RequestError.isCertificateError(error.code))
                if (!routeBroken && !error.retryable)
                    break
            }
        }
        throw lastError
    }
}

module.exports = PriceProviderBase