# @reflector/reflector-exchanges-connector

Spot candles from Binance, Bitget, Bitstamp, Bybit, Coinbase, Crypto.com, Gate, Kraken, KuCoin, OKX and WhiteBIT for the Reflector oracle, aggregated per asset and minute.

## Sources

`options.sources` names the exchanges to read. Without it the connector reads `binance`, `bybit`, `coinbase`, `kraken`, `okx`, `bitstamp`, `cryptocom`, `kucoin`, `bitget` and `whitebit`; `gate` is implemented but read only when named. Every node must read the same sources, since each one adds its own candles to the matrix.

Bitstamp, Coinbase and Crypto.com report base volume only, so their quote volume is the base volume times the average of the candle's open, high, low and close. Only OKX and Gate flag an unconfirmed candle. Bitstamp, Crypto.com, KuCoin and Bitget return the minute that is still open when the window covers it, and WhiteBIT refuses a window that ends in the future, so callers ask for closed minutes only; `reflector-node` asks at T+15 s for the minute that closed at T.

## Requests

Every exchange call goes through `PriceProviderBase.__makeRequest`: 10 s total deadline (a provider's own timeout is capped), 5 MiB body cap, no redirects, 2xx only. Failures throw `RequestError` (`host`, `status`, `code`, `retryable`); logs carry the host and status, never URLs or headers. The `x-gateway-validation` header is sent to gateways only, and never to a gateway that gets signed requests (see below).

`setGateway(urls, validationKey, useCurrentProvider, signing)` puts the connector into one of three states, and only the first of them issues a direct request:

- **No gateways configured** (`null`, `undefined` or an empty list): direct is the only route. An explicitly empty list counts as unconfigured rather than failed, because `reflector-node` writes `{urls: []}` the first time a node boots without a `gateways.json`.
- **At least one usable gateway**: in a fetch, a request goes to its lane's gateway first (see "Lanes"), then to the other configured gateways in config order, leaving out those broken for the exchange (below); a request outside the lanes, such as the market list, goes to the rotated gateway first, then to the remaining configured gateways in order. The walk never ends in a direct request — when every gateway fails, the request fails and the provider contributes zero-volume candles for that tick. `useCurrentProvider` puts the local host in the list as one more route of its own, walked last; that is a choice by the operator, not a fall-back, and it is the only thing that can put a direct route in the list — an `undefined` arriving in the configured list is rejected like any other non-string.
- **Gateways configured and none of them usable**: no route at all. An entry is usable only when it is a string that parses to a URL with a host, so `null`, `undefined`, an array hole, a number, an object, an array, a boolean, an empty or whitespace-only string and a url with no host (`mailto:`, `data:`, `foo:bar`) are all rejected; the log reason distinguishes them (`not-a-string (undefined)`, `not-a-string (object)`, `unparseable`, `no-host`). `setGateway` logs an error naming how many were configured and why each was dropped — never the entries themselves — and every request then fails with `RequestError` code `ERR_NO_GATEWAY` before any transport call.

On a gateway route the walk goes on to the next gateway after a retryable failure (a `429`, a `5xx`, a dropped connection; Bybit's code `10006` in a `200` answer counts as a `429`), and also after a failure that is about the gateway itself: a `407` (the gateway refused the key), a TLS certificate failure, or an answer that cannot be verified (below). These three are not retryable, so a caller's retries do not walk the gateways again. Any other answer is final.

Each fetch keeps a list of the gateways that failed for an exchange's host. A gateway goes on that list when its request for the host timed out, its connection was refused or reset, or it failed in one of the ways that are about the gateway: an invalid gateway url, an answer to a signed request without a valid signature (below), a `407`, a certificate failure. For the rest of the fetch it gets no more requests for that host: its lane moves to another route or stops (see "Lanes"), and the walk of every other request passes it over. An error of the exchange that a working gateway passes on, such as a `429` or a `5xx`, leaves the gateway in use; the request still walks on to the next gateway, as above. When every gateway is on the list, a request fails with `ERR_NO_GATEWAY` before any transport call, and no request goes direct. The list belongs to one fetch: the next fetch starts with none, so a gateway that has recovered is used again within a minute. The direct route is never on the list.

The fourth argument, `signing`, is `{key, urls}`: `key` is a second key, and `urls` names the gateways that get signed requests, as the same strings that are in `urls`. The node decides which gateways those are; the connector decides nothing about a gateway by itself. A request through a gateway of `signing.urls` carries no `x-gateway-validation` and never the key: it carries a timestamp, a nonce, the body hash and an HMAC-SHA256 over them, the method and the path, keyed with `signing.key`, and the gateway (1.1.0 and later) signs its answer. The answer is verified with the key the request was signed with, also when `setGateway` is called again while the request runs, before its status counts, and is then parsed as axios would parse it, so providers read the same `response.data`. An answer without a valid signature, whatever its status, fails with `RequestError` code `ERR_GATEWAY_SIGNATURE` (`RequestError.unsignedCode`): a broken route, and not retryable. A request through any other gateway carries `x-gateway-validation: <validationKey>` and no signature header, as in 2.1.1. A url of `signing.urls` that is not one of the gateways is ignored. `setGateway` returns `true` only when `signing` is an object with a non-empty string `key` and an array `urls`; any other value, `true` included, means no gateway gets signed requests, and it returns `false`. An older connector ignores the argument and returns nothing, so a caller can tell the two apart. The protocol is described in the gateway's README.

A provider cannot loosen these limits: per-request `maxRedirects`, `maxContentLength`, `maxBodyLength` and `validateStatus` are overridden. A failure after a 2xx status (a connection dropped mid-body) is retryable; TLS certificate failures are not. Binance's market list is requested as `exchangeInfo?showPermissionSets=false&symbolStatus=TRADING` (about 2.4 MiB; the unfiltered list exceeds the body cap).

## Data shape

`getPriceData({assets, baseAsset, from, period, count, options})` returns `count` slots of `assets.length` arrays of `TradeData`. `period` is a positive whole number of minutes, at most 60, given in seconds as a number; any other value throws. The matrix is dense: a pair or provider that produced nothing contributes zero-volume candles, which the node treats as no data. Candles are placed by their own timestamp, so a minute an exchange omitted is zero and later minutes stay aligned. Unconfirmed candles (OKX, Gate) are attempted up to three times (two retries) with a back-off and then blanked; confirmed candles are kept. Exchange error envelopes returned with HTTP 200 are rejected and every numeric field is validated before it is parsed.

The whole fetch has a 45 s limit (`options.deadline`, in milliseconds). When it runs out, `getPriceData` returns what has answered; every pair still running gets the same zero-volume candles as a failed request, and a warning names the exchange and how many pairs were left out. In `combine` mode a pair is still running until all of its markets have answered. No lane starts a request and no retry starts after the limit. So an exchange that hangs or fails slowly costs only its own data, and the other exchanges' data still reaches the node in time.

The amounts of a market priced in USDT or USDC are dollars after the conversion (see "Dollar conversion"), so a figure looks the same whether it was converted or not.

Market lists refresh in one-hour wall-clock windows so all nodes reload after the same boundary and select the same markets for a pair.

## Market selection

An asset is looked up under one name only: its own, or the exchange's ticker for it (`tickers`: Kraken trades BTC as `XBT` and DOGE as `XDG`). It is never read from a market of another asset. Names are compared exactly as passed, so pass them in their usual spelling (`USDT`, not `usdt`): some providers fold case when they build a symbol, and there a differently cased name would still reach the asset's markets while the rules that go by name would not recognise it.

`USD` is the one name that stands for several. Each provider tries it as its quote currencies, in its own order (`quoteCurrencies`), most liquid first:

| Providers | Order |
| --- | --- |
| Binance, Bitget, Bybit, Gate, KuCoin, OKX, WhiteBIT | USDT, USDC, USD |
| Bitstamp, Coinbase, Crypto.com, Kraken | USD, USDT, USDC |

When the pair's other asset is itself one of those quote currencies (USDT, USDC), `USD` is tried as `USD` only: a dollar stablecoin is priced against dollars and never against another stablecoin, and an exchange without that market has no market for it. `USD` is treated the same way on either side of the pair. A base asset other than `USD` is matched under its own name.

`getMarkets(pair)` returns at most one market per quote currency, in that order. For each quote currency a direct market is preferred over an inverted one. `getSymbolInfo(pair)` is the first of them.

`options.marketMode` decides how many of those markets a provider reads:

- `first` (default): only the first market, one request per pair.
- `combine`: every market, one request each. For each minute the volumes and quote volumes of the markets that returned data are summed exactly (BigInt) into one candle labelled with the provider's name. A market that fails after its retries, or a candle still unconfirmed after them, is left out of the sum; a minute with nothing left is zero. A node that missed a market reports a smaller sum, which the other nodes do not confirm, just as they would not confirm zeros. When every node misses the same market, for example one delisted between market reloads, their smaller sums agree and the provider still counts.

Any other value throws. Every node must use the same mode, since it changes the volumes the node reports. A failed market is logged with its symbol.

## Dollar conversion

A market priced in USDT or USDC reports its amounts in that coin. The connector turns them into dollars with the rate of the same exchange, so each exchange is converted with its own rate. A market priced in dollars is not converted. Only the pairs against `USD` are converted; any other base asset is left as it is.

The rate comes from the exchange's own market of the coin against dollars (`USDTUSD` on Binance, `USDT-USD` on OKX). For a minute, the rate is the dollars of that market's candle over its coins. It is never rounded into a number first: the conversion multiplies the amounts as whole numbers (`BigInt`, in units of 0.0000001) and divides once at the end, rounding down. A rate in two steps is one expression with one division, not two conversions in a row. No `Number` is used, so every node gets the same figure to the last digit.

Some exchanges have no market of their own for USDC. With two steps (`conversionSteps: 2`, not the default), the connector then goes through the market between the two coins and the other coin's market against dollars: USDC to USDT, then USDT to dollars. The route is chosen from the market list only, so it does not change when a market is quiet for a minute. An exchange with a direct market never falls back to two steps. With one step, the default, Coinbase and OKX, which have no USDC/USD market, report EURC (78% of its volume) with 1 USDC as 1 dollar.

The routes as the market lists stood on 2026-11-26. The "Two steps" entries apply only with `conversionSteps: 2`:

| Exchange | USDT | USDC |
| --- | --- | --- |
| Binance, Bitget, WhiteBIT | Direct | Direct |
| Bybit, OKX | Direct | Two steps |
| Kraken, Bitstamp | Direct | Direct |
| Coinbase | Direct | Two steps |
| Crypto.com | Direct | Two steps if it lists a USDT/USDC market (not checked), else none |
| KuCoin, Gate | None | None |

There are four cases without a rate of the minute's own:

- **No rate market:** the exchange has no route for the coin. The amounts are reported as they are, as dollars.
- **No trade:** a market of the route had no trade in that minute. The minute is converted with the exchange's most recent rate, if it is no more than 15 minutes old: the latest earlier minute in which every market of the route has a confirmed candle with a trade, at most 15 minutes before the minute. A minute is never converted with a later one, and a rate in two steps comes from one minute in which both markets traded, never one minute for each. If there is no such minute, the minute is counted as dollars.
- **Blank:** a request of the route failed, or its candle for the minute is unconfirmed, or it was still running when the fetch limit came. The markets it converts are reported with zero volume for that minute, and they are not requested when the failure is already known. Counting them as dollars could publish a wrong price.
- **Rate market not tradable:** each fetch asks the exchange whether each market of the route is tradable, by the field its market list is filtered on. When one is not, or the exchange no longer has it, the coin has no rate market for that fetch and the amounts are reported as they are, as dollars. When the exchange does not answer, the route stands and a warning is written.

Binance, Bitget, Bybit, Coinbase, Kraken and OKX are asked about the one market. The other exchanges can only send their whole market list; it is read for this answer only and does not replace the list the markets are selected from. Today that is Bitstamp, Crypto.com and WhiteBIT, since KuCoin and Gate have no rate market (see the table above). The status request goes out with the market's first candle request, on the same lane, and takes no start slot of the lane. It gets the fetch's `timeout` and, like any request, is tried first on its lane's gateway, then on each other gateway not broken for the exchange in turn and, with `useCurrentProvider`, on the local host last (see "Requests"), so it can take up to the timeout times their number. It has no retries of its own. A fetch of several minutes uses one answer for all of its minutes, and the answer is not kept for the next fetch. A market that is not tradable gives no rate also when its candle request failed, so a market the exchange has removed does not blank the coin once the exchange's answer arrives. A rate market has answered only when both of its requests have, so the pairs it converts wait for the status request while it runs, and are still running at the fetch limit if it is. A pair whose own market is a route's market (USDT or USDC asked for as an asset) reads that same market, which is requested once, so it waits for the status request too, and is left out if the status request is still running at the fetch limit. The status does not change its figures.

Binance and Bitget answer HTTP 400 and Coinbase HTTP 404 for a market they do not have. Gateway 1.0.7 and earlier answer 502 for any error of the exchange, so when the connector reaches the exchange only through such gateways, the status request fails on each of them and there is no answer. The route stands, the removed market's candle request fails the same way, and the markets it converts are blank until the next hourly reload of the market list drops the market. Directly, or through a gateway that passes 400 and 404 on, the answer arrives and the amounts are counted as dollars. Bybit, Kraken and OKX answer 200 for a market they do not have, and a market that is listed but not trading is a 200 answer on every exchange, so neither case is affected.

The earlier minutes come from the same request: a route's market is asked for the minutes of the fetch and the 15 minutes before the first of them, so 16 candles for one minute. Nothing is remembered between fetches, so a restarted node gets the same rate for a minute as a node that never stopped, and a minute gets the same rate whether it is fetched alone or among others. There is one exception: the status of a rate market is the exchange's answer at the moment of the fetch. After a rate market stops or resumes trading, a fetch of several minutes, such as a restarted node's backfill, treats its earlier minutes by the current status, while a node that fetched those minutes one at a time treated each of them by the status when it was fetched. With candles longer than a minute, the look-back is the candles that fit into 15 minutes. The exchange must answer `count` plus 15 candles in one request; `reflector-node` asks for at most 15 minutes, so at most 30 candles. A pair whose own market is a route's market (USDT or USDC asked for as an asset) still reports only the minutes asked for. The 15 minutes are fixed in the connector; there is no option for them.

`options.conversionSteps` sets how far the connector goes:

- `0`: no conversion; USDT and USDC are read as dollars and no rate is requested.
- `1` (default): only the coin's own market against dollars; a coin without one has no rate market.
- `2`: the own market, or else the route through the other coin.

Any other value throws. Every node must use the same value, since it changes the volumes the node reports. `reflector-node` passes nothing, so a node runs the default of the connector version it installed.

The route's markets are requested first, as the first requests the lanes take, before the markets they convert, and a market that is both a rate market and an asset's market is requested once. No lane waits for them: a slow rate request holds back only the pairs it converts. A pair whose rate is still running at the fetch limit is left blank, like any pair still running. Rate requests get the same retries as any market.

Once per minute of a fetch, after the exchanges have answered, the connector logs one line with the minute (`ts`, the start of the minute, in seconds, as the candles carry it) and, for each exchange that needed a rate, what each coin used. It is written with `console.warn` when any coin is blank or its rate market is not tradable, otherwise with `console.info`. No line is written when no exchange needed a rate. The rate in the line is for reading only; nothing computes with it. An exchange that failed as a whole is left out. The texts:

```
{msg: 'Dollar conversion', ts: 1700000000, rates: {
    binance: {USDT: '0.9500000 (USDTUSD)'},
    okx: {USDC: '0.9500000 (USDC-USDT, USDT-USD)'},
    bybit: {USDT: '0.9990000 (USDTUSD, 12 min old)'},
    kucoin: {USDT: 'no rate market'},
    bitstamp: {USDT: 'no trade (usdtusd)'},
    kraken: {USDT: 'blank (USDTUSD)'},
    whitebit: {USDT: 'not tradable (USDT_USD)'}}}
```

The rate has 7 decimals, rounded down, and names the markets it came from. When the rate is not the minute's own, the same text also says how many minutes old it is (`bybit` above); `no trade` means there was no rate in the 15 minutes either. With a `blank` or `not tradable` text in it, the line is a warning. For a rate in two steps, `no trade` and `blank` list both markets, the market between the two coins first, and do not say which of the two had no trade or failed. `not tradable` names only the markets that are not tradable, in the same order.

## Lanes

Each exchange's requests form one queue, and lanes take requests from it in queue order. A lane starts a request, waits for it to end, and takes the next request from the queue no sooner than `batchDelay` after the previous start on its route (without gateways, on the lane itself); it does not wait for a rate request (below). `batchSize` is the number of lanes and `batchDelay` the least time between two starts on one lane; the option names are kept for callers.

- **With gateways**: one lane per gateway, in config order, and at most `batchSize` of them, so two lanes never share a gateway. A url that is not usable takes no lane. With `useCurrentProvider` the local host is the last route, and it has a lane of its own when `batchSize` leaves room for it.
- **Without gateways**: `batchSize` lanes, all direct, each with a start slot of its own, so up to `batchSize` requests start per `batchDelay`, as with batches before. Lane i of one call and lane i of an overlapping call share lane i's slot.
- **`batchSize` 0 or less**: every request starts at once, with no pacing.

A lane's request goes to the lane's own gateway first, and walks to the other gateways only when that one fails (see "Requests"). One slow or hanging gateway therefore holds back only the request on its lane, while the other lanes go on taking requests. A lane whose gateway is broken for the exchange moves to the first configured route, in config order, that is not broken and has no lane (a gateway beyond `batchSize`, or the local host of `useCurrentProvider`), and goes on there at that route's pace; so two lanes still never share a route. It stops when no such route is left. When every configured route is broken for the exchange, the requests no lane took are not sent: they get the zero-volume candles of a failed request, and one warning gives their number: `{msg: 'Every gateway failed for the exchange; requests not sent', exchange, requests}`. At the fetch limit no lane starts a request, and what is still running is left out (see "Data shape").

Two starts on one route are at least `batchDelay` apart, whichever lane or call they belong to; without gateways the same holds for each direct lane. The start slot is reserved before the wait, so a call that follows another one right away, or runs next to it, waits its turn. Nothing waits after a lane's last request. A request that walks on to another gateway after its own failed, and a retry, are not paced.

A lane waits for the end of an asset request before it takes the next request, but not for a rate request; an exchange has at most two rate markets per fetch, each with its status request. So at most `batchSize` asset requests of an exchange are in flight at once, plus its rate requests, and a slow rate request holds back only the pairs it converts.

`batchSize` counts requests, not pairs, and a pair without a market (or an identity pair) is answered without a request, so it takes no slot. `reflector-node` passes its number of gateways as `batchSize` and 1.5 s as `batchDelay`, so each gateway sends each exchange about one request per 1.5 s, as with batches; a request that walks on from a failed gateway comes on top.

A market that two requested assets resolve to is requested once. The markets of the rate routes (see "Dollar conversion") head an exchange's queue, so the lanes take them before the markets they convert.

`combine` mode, with up to three markets per pair, sends up to three times as many requests as `first` mode. `reflector-node` estimates its fetch timeout from the number of pairs, so turning `combine` on there also needs that estimate to count markets.

## Tests

- `npm test`: offline (local HTTP server and stubbed requests).
- `npm run test:integration`: live exchanges.

