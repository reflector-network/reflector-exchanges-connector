# @reflector/reflector-exchanges-connector

Spot candles from Binance, Bitget, Bitstamp, Bybit, Coinbase, Crypto.com, Gate, Kraken, KuCoin, OKX and WhiteBIT for the Reflector oracle, aggregated per asset and minute.

## Sources

`options.sources` names the exchanges to read. Without it the connector reads `binance`, `bybit`, `coinbase`, `kraken`, `okx`, `bitstamp`, `cryptocom`, `kucoin`, `bitget` and `whitebit`; `gate` is implemented but read only when named. Every node must read the same sources, since each one adds its own candles to the matrix.

Bitstamp, Coinbase and Crypto.com report base volume only, so their quote volume is the base volume times the average of the candle's open, high, low and close. Only OKX and Gate flag an unconfirmed candle. Bitstamp, Crypto.com, KuCoin and Bitget return the minute that is still open when the window covers it, and WhiteBIT refuses a window that ends in the future, so callers ask for closed minutes only; `reflector-node` asks at T+15 s for the minute that closed at T.

## Requests

Every exchange call goes through `PriceProviderBase.__makeRequest`: 10 s total deadline (a provider's own timeout is capped), 5 MiB body cap, no redirects, 2xx only. Failures throw `RequestError` (`host`, `status`, `code`, `retryable`); logs carry the host and status, never URLs or headers. The `x-gateway-validation` header is sent to gateways only.

`setGateway(urls, validationKey, useCurrentProvider)` puts the connector into one of three states, and only the first of them issues a direct request:

- **No gateways configured** (`null`, `undefined` or an empty list): direct is the only route. An explicitly empty list counts as unconfigured rather than failed, because `reflector-node` writes `{urls: []}` the first time a node boots without a `gateways.json`.
- **At least one usable gateway**: the rotated gateway is tried first, then the remaining configured gateways in order. The walk never ends in a direct request — when every gateway fails, the request fails and the provider contributes zero-volume candles for that tick. `useCurrentProvider` puts the local host in the list as one more route of its own, walked last; that is a choice by the operator, not a fall-back, and it is the only thing that can put a direct route in the list — an `undefined` arriving in the configured list is rejected like any other non-string.
- **Gateways configured and none of them usable**: no route at all. An entry is usable only when it is a string that parses to a URL with a host, so `null`, `undefined`, an array hole, a number, an object, an array, a boolean, an empty or whitespace-only string and a url with no host (`mailto:`, `data:`, `foo:bar`) are all rejected; the log reason distinguishes them (`not-a-string (undefined)`, `not-a-string (object)`, `unparseable`, `no-host`). `setGateway` logs an error naming how many were configured and why each was dropped — never the entries themselves — and every request then fails with `RequestError` code `ERR_NO_GATEWAY` before any transport call.

A provider cannot loosen these limits: per-request `maxRedirects`, `maxContentLength`, `maxBodyLength` and `validateStatus` are overridden. A failure after a 2xx status (a connection dropped mid-body) is retryable; TLS certificate failures are not. Binance's market list is requested as `exchangeInfo?showPermissionSets=false&symbolStatus=TRADING` (about 2.4 MiB; the unfiltered list exceeds the body cap).

## Data shape

`getPriceData({assets, baseAsset, from, period, count, options})` returns `count` slots of `assets.length` arrays of `TradeData`. The matrix is dense: a pair or provider that produced nothing contributes zero-volume candles, which the node treats as no data. Candles are placed by their own timestamp, so a minute an exchange omitted is zero and later minutes stay aligned. Unconfirmed candles (OKX, Gate) are attempted up to three times (two retries) with a back-off and then blanked; confirmed candles are kept. Exchange error envelopes returned with HTTP 200 are rejected and every numeric field is validated before it is parsed.

The whole fetch has a 45 s limit (`options.deadline`, in milliseconds). When it runs out, `getPriceData` returns what has answered; every pair still running gets the same zero-volume candles as a failed request, and a warning names the exchange and how many pairs were left out. In `combine` mode a pair is still running until all of its markets have answered. No new batch or retry starts after the limit. So an exchange that hangs or fails slowly costs only its own data, and the other exchanges' data still reaches the node in time.

Market lists refresh in 6-hour wall-clock windows so all nodes reload after the same boundary and select the same markets for a pair.

## Market selection

An asset is looked up under one name only: its own, or the exchange's ticker for it (`tickers`: Kraken trades BTC as `XBT` and DOGE as `XDG`). It is never read from a market of another asset. Names are compared exactly as passed, so pass them in their usual spelling (`USDT`, not `usdt`): some providers fold case when they build a symbol, and there a differently cased name would still reach the asset's markets while the rules that go by name would not recognise it.

`USD` is the one name that stands for several. Each provider tries it as its quote currencies, in its own order (`quoteCurrencies`), most liquid first:

| Providers | Order |
| --- | --- |
| Binance, Bitget, Bybit, Gate, KuCoin, OKX, WhiteBIT | USDT, USDC, USD |
| Bitstamp, Coinbase, Crypto.com, Kraken | USD, USDT, USDC |

When the pair's other asset is itself one of those quote currencies (USDT, USDC), `USD` is tried as `USD` only: a dollar stablecoin is priced against dollars and never against another stablecoin, and an exchange without that market has no market for it. `USD` is treated the same way on either side of the pair. A base asset other than `USD` is matched under its own name.

`getMarkets(pair)` returns at most one market per quote currency, in that order. For each quote currency a direct market is preferred over an inverted one. `getSymbolInfo(pair)` is the first of them.

KuCoin and Gate have no market for USDT, their first quote currency, against `USD`, and their other prices are already read as if USDT were worth one dollar. These two (`ownDollarIsOne`) therefore report USDT as exactly 1: the identity candle (volume 1, quote volume 1), which costs no request. When the exchange's market list does have a market for the coin against `USD`, the coin is never reported as 1, and a market list that did not load answers nothing. No other exchange and no other coin is treated this way. The two exchanges are named in the code, so the set of exchanges that answer a constant does not change when an exchange delists or halts a market.

`options.marketMode` decides how many of those markets a provider reads:

- `first` (default): only the first market, one request per pair.
- `combine`: every market, one request each. For each minute the volumes and quote volumes of the markets that returned data are summed exactly (BigInt) into one candle labelled with the provider's name. A market that fails after its retries, or a candle still unconfirmed after them, is left out of the sum; a minute with nothing left is zero. A node that missed a market reports a smaller sum, which the other nodes do not confirm, just as they would not confirm zeros. When every node misses the same market, for example one delisted between market reloads, their smaller sums agree and the provider still counts.

Any other value throws. Every node must use the same mode, since it changes the volumes the node reports. A failed market is logged with its symbol.

## Batches

`batchSize` counts requests, not pairs, and a pair without a market (or an identity pair) is answered without a request, so it takes no slot. Each batch's requests are sent at once. A provider's batches start at least `batchDelay` apart, also across calls, so a call that follows another one right away, or runs next to it, waits its turn; nothing waits after a call's last batch. `reflector-node` passes its number of gateways as `batchSize` and 1.5 s as `batchDelay`, and gateways rotate per exchange host, so each gateway sends each exchange about one request per 1.5 s.

`combine` mode, with up to three markets per pair, takes up to three times as many batches as `first` mode. `reflector-node` estimates its fetch timeout from the number of pairs, so turning `combine` on there also needs that estimate to count markets.

## Assets a provider does not price

A provider's `skip` list names the assets it gives no dollar price for although the exchange lists a market: the market is too quiet to count as a source. A skipped asset keeps its slot with zero-volume candles and costs no request. The provider's other assets are read as usual, and so are the skipped asset's markets against anything but `USD`.

| Provider | Does not price |
| --- | --- |
| Bitget | USDT, USDC |
| Bitstamp | USDC, EURC |
| Bybit | USDT |
| Crypto.com | USDT, EURC |
| OKX | USDT, EURC |
| WhiteBIT | USDT, USDC |

An asset goes on a provider's list when the median five-minute dollar volume of its market there is under 1,000 over 48 hours. `node tools/measure-markets.js [hours] [assets]` (48 and `USDT,USDC,EURC` by default) measures that with the providers' own code and the lists ignored. For each market it prints the share of five-minute windows with trades, the total, the 10th-percentile and median window volume, the largest gap from the busiest market of the same asset, and whether the result agrees with the list. It calls the exchanges directly and only reports: a list changes by an edit. Every node must run the same lists, since a skipped asset changes the candles a node reports.

## Tests

- `npm test`: offline (local HTTP server and stubbed requests).
- `npm run test:integration`: live exchanges.

