/*eslint-disable no-console */
//Measures how much the markets behind a skip-list entry trade. For every provider it takes the first market the
//selection rule resolves for each asset priced in USD, with the provider's skip list ignored, reads five-minute candles
//for the last N hours and prints one table per asset. It calls the exchanges directly and changes nothing.
//Kraken serves only its latest 720 candles, so more than 60 hours under-reports it.
//Usage: node tools/measure-markets.js [hours=48] [assets=USDT,USDC,EURC]
const ExchangesPriceProvider = require('../src')
const Asset = require('../src/models/asset')
const Pair = require('../src/models/pair')

const windowSeconds = 300
const windowsPerRequest = 144 //12 hours of five-minute candles
const volumeScale = 10000000 //TradeData keeps amounts with 7 decimals
const medianLine = 1000 //dollars; a market whose median window is under it puts the asset on the provider's skip list
const offLine = 0.005 //a window this far from the busiest market counts as off
const pause = 400 //ms between two requests to one exchange
const timeout = 10000

const hours = Number(process.argv[2] || 48)
const assets = (process.argv[3] || 'USDT,USDC,EURC').split(',').filter(name => name)

/**
 * @param {number} ms - delay in milliseconds
 * @returns {Promise<void>}
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * @param {number[]} sorted - values in ascending order
 * @param {number} share - 0..1
 * @returns {number}
 */
function percentile(sorted, share) {
    return sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]
}

/**
 * @param {PriceProviderBase} provider - provider with loaded markets
 * @param {Pair} pair - USD and the measured asset
 * @param {{symbol: string, inversed: boolean}} market - market to read
 * @param {number} from - first window, in seconds
 * @param {number} windows - number of five-minute windows
 * @returns {Promise<{volumes: number[], prices: number[]}>} dollar volume and price of every window; 0 for no trades
 */
async function readWindows(provider, pair, market, from, windows) {
    const volumes = []
    const prices = []
    for (let done = 0; done < windows; done += windowsPerRequest) {
        const count = Math.min(windowsPerRequest, windows - done)
        const candles = await provider.getTradesData(pair, from + done * windowSeconds, windowSeconds / 60, count, timeout, market)
        for (const candle of candles) {
            const traded = candle.volume > 0n && candle.quoteVolume > 0n
            volumes.push(traded ? Number(candle.volume) / volumeScale : 0)
            prices.push(traded ? Number(candle.volume) / Number(candle.quoteVolume) : 0)
        }
        await sleep(pause)
    }
    return {volumes, prices}
}

/**
 * @param {PriceProviderBase} provider - provider to measure
 * @param {number} from - first window, in seconds
 * @param {number} windows - number of five-minute windows
 * @returns {Promise<object[]>} one row per asset the provider has a market for, or a single failed row
 */
async function measureProvider(provider, from, windows) {
    const skipped = provider.skip
    provider.skip = [] //the measurement is what justifies an entry, so it looks at the market the entry hides
    try {
        await provider.loadMarkets(timeout)
    } catch (e) {
        return [{provider: provider.name, failed: `market list: ${e.message}`}]
    }
    const rows = []
    for (const asset of assets) {
        const pair = new Pair(new Asset('USD'), new Asset(asset))
        const [market] = provider.getMarkets(pair)
        if (!market)
            continue
        const row = {provider: provider.name, asset, symbol: market.symbol, skipped: skipped.includes(asset)}
        try {
            Object.assign(row, await readWindows(provider, pair, market, from, windows))
        } catch (e) {
            row.failed = e.message
        }
        rows.push(row)
    }
    return rows
}

/**
 * @param {object} row - measured market
 * @param {object} reference - busiest market of the same asset
 * @returns {string} markdown table row
 */
function formatRow(row, reference) {
    const total = row.volumes.reduce((sum, volume) => sum + volume, 0)
    const traded = row.volumes.filter(volume => volume > 0).length
    const sorted = [...row.volumes].sort((a, b) => a - b)
    const median = percentile(sorted, 0.5)
    let off = 0
    let compared = 0
    let largest = 0
    row.prices.forEach((price, i) => {
        const referencePrice = reference.prices[i]
        if (!(price > 0 && referencePrice > 0))
            return
        compared++
        const gap = Math.abs(price / referencePrice - 1)
        if (gap > offLine)
            off++
        largest = Math.max(largest, gap)
    })
    const under = median < medianLine
    return `| ${row.provider} | ${row.symbol} | ${traded}/${row.volumes.length} (${Math.round(100 * traded / row.volumes.length)}%) | ` +
        `${Math.round(total)} | ${Math.round(percentile(sorted, 0.1))} | ${Math.round(median)} | ` +
        `${row === reference ? 'reference' : `${(100 * largest).toFixed(2)}% (${off}/${compared} off)`} | ` +
        `${row.skipped ? 'yes' : 'no'} | ${under ? 'yes' : 'no'}${under === row.skipped ? '' : ' (differs from the list)'} |`
}

async function main() {
    if (!(hours > 0) || assets.length === 0)
        throw new Error('Usage: node tools/measure-markets.js [hours=48] [assets=USDT,USDC,EURC]')
    const windows = Math.round(hours * 3600 / windowSeconds)
    const lastClosed = Math.floor(Date.now() / (windowSeconds * 1000)) * windowSeconds
    const from = lastClosed - windows * windowSeconds
    console.log(`${windows} five-minute windows from ${new Date(from * 1000).toISOString()} to ${new Date(lastClosed * 1000).toISOString()}`)
    const rows = (await Promise.all(ExchangesPriceProvider.providers.map(provider => measureProvider(provider, from, windows)))).flat()
    for (const row of rows.filter(r => r.failed))
        console.log(`${row.provider}${row.symbol ? ` ${row.symbol}` : ''}: failed, ${row.failed}`)
    for (const asset of assets) {
        const measured = rows.filter(row => row.asset === asset && !row.failed)
        console.log(`\n${asset}`)
        if (measured.length === 0) {
            console.log('no market on any provider')
            continue
        }
        const total = row => row.volumes.reduce((sum, volume) => sum + volume, 0)
        measured.sort((a, b) => total(b) - total(a))
        console.log('| Provider | Market | Windows with trades | Total, $ | p10 window, $ | Median window, $ | Largest gap | Skipped today | Under the line |')
        console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
        for (const row of measured)
            console.log(formatRow(row, measured[0]))
    }
}

main().then(() => process.exit(0), e => {
    console.error(e.message)
    process.exit(1)
})
