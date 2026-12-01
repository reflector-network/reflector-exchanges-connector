/*eslint-disable no-undef */
const TradeData = require('../src/models/trade-data')
const {getRate, convertCandles, formatRate, describeRate} = require('../src/conversion')

const start = 1700000000
//amounts are in units of 0.0000001, as TradeData holds them
const candle = (volume, quoteVolume, ts = start, completed = true) => new TradeData({ts, volume, quoteVolume, inversed: false, source: 'test', completed})
const converted = (volume, routeCandles, quoteVolume = 7n) => convertCandles([candle(volume, quoteVolume)], routeCandles)[0]

describe('the conversion arithmetic', () => {
    test('a rate of exactly 1 changes nothing', () => {
        expect(converted(123n, [[candle(5000000n, 5000000n)]]).volume).toBe(123n)
    })
    test('the rate market\'s own coins convert to exactly its dollars', () => {
        expect(converted(30000000n, [[candle(28600000n, 30000000n)]]).volume).toBe(28600000n)
    })
    test('a result that does not divide evenly is rounded down', () => {
        expect(converted(10n, [[candle(2n, 3n)]]).volume).toBe(6n)
    })
    test('30,000,000 USDT at 2.86 dollars for 3 USDT is exactly 28,600,000 dollars', () => {
        expect(converted(300000000000000n, [[candle(28600000n, 30000000n)]]).volume).toBe(286000000000000n)
    })
    test('two steps are one division', () => {
        expect(converted(10n, [[candle(2n, 3n)], [candle(3n, 2n)]]).volume).toBe(10n) //two divisions in a row give 9
    })
    test('two steps on the cross market\'s own amount equal one step on its other side', () => {
        expect(converted(9n, [[candle(7n, 9n)], [candle(5n, 11n)]]).volume).toBe(3n)
        expect(converted(7n, [[candle(5n, 11n)]]).volume).toBe(3n)
    })
    test('amounts above 2^53 units convert exactly', () => {
        expect(converted(2n ** 60n + 1n, [[candle(2n, 1n)]]).volume).toBe(2305843009213693954n)
        expect(converted(10n ** 20n, [[candle(999999999n, 1000000000n)]]).volume).toBe(99999999900000000000n)
    })
    test('the coins and the rest of the candle stay as they are', () => {
        expect(converted(10n, [[candle(2n, 3n)]], 77n)).toMatchObject({quoteVolume: 77n, ts: start, source: 'test', completed: true})
    })
})

describe('when there is no rate', () => {
    const asset = [candle(10n, 7n, start), candle(20n, 7n, start + 60)]

    test('no route on the exchange: the candles come back as they are', () => {
        expect(convertCandles(asset, null)).toBe(asset)
        expect(getRate(null, start)).toEqual({outcome: 'no rate market'})
    })
    test.each([[null], [undefined]])('a rate request that is %s blanks every minute', leg => {
        expect(convertCandles(asset, [leg]).map(c => [c.ts, c.volume, c.quoteVolume, c.completed]))
            .toEqual([[start, 0n, 0n, true], [start + 60, 0n, 0n, true]])
    })
    test('an unconfirmed rate candle blanks its own minute only', () => {
        const rate = [candle(1n, 2n, start), candle(1n, 2n, start + 60, false)]
        expect(convertCandles(asset, [rate]).map(c => c.volume)).toEqual([5n, 0n])
    })
    test('a minute the rate market has no candle for is blank', () => {
        expect(convertCandles(asset, [[candle(1n, 2n, start)]]).map(c => c.volume)).toEqual([5n, 0n])
    })
    test.each([[0n, 0n], [0n, 5n], [5n, 0n]])('a rate candle of %s for %s is no trade: the minute is unchanged', (volume, quoteVolume) => {
        const result = convertCandles(asset, [[candle(volume, quoteVolume, start), candle(1n, 2n, start + 60)]])
        expect(result[0]).toBe(asset[0])
        expect(result.map(c => c.volume)).toEqual([10n, 10n])
        expect(getRate([[candle(volume, quoteVolume)]], start)).toEqual({outcome: 'no trade'})
    })
    test('in two steps a failed market wins over one without a trade', () => {
        expect(getRate([null, [candle(0n, 0n)]], start)).toEqual({outcome: 'blank'})
        expect(getRate([[candle(0n, 0n)], undefined], start)).toEqual({outcome: 'blank'})
    })
    test('rate candles are matched by timestamp, not by position', () => {
        const rate = [candle(1n, 4n, start + 60), candle(1n, 2n, start)]
        expect(convertCandles(asset, [rate]).map(c => c.volume)).toEqual([5n, 5n])
    })
    test('a market that failed itself stays failed', () => {
        expect(convertCandles(null, [[candle(1n, 2n)]])).toBe(null)
    })
})

describe('the rate for the log', () => {
    test('getRate returns the two amounts, never a number', () => {
        expect(getRate([[candle(28600000n, 30000000n)]], start)).toEqual({outcome: 'rate', numerator: 28600000n, denominator: 30000000n})
        expect(getRate([[candle(2n, 3n)], [candle(3n, 2n)]], start)).toEqual({outcome: 'rate', numerator: 6n, denominator: 6n})
    })
    test('formatRate writes 7 decimals, rounded down', () => {
        expect(formatRate(28600000n, 30000000n)).toBe('0.9533333')
        expect(formatRate(1n, 1n)).toBe('1.0000000')
        expect(formatRate(21n, 20n)).toBe('1.0500000')
    })
})

describe('the text of the log line', () => {
    const route = symbols => symbols.map(symbol => ({market: {symbol}}))
    test('a rate with the markets it came from', () => {
        const candles = new Map([['USDC-USDT', [candle(9500000000n, 10000000000n)]], ['USDT-USD', [candle(5n, 5n)]]])
        expect(describeRate(route(['USDT-USD']), candles, start)).toEqual({outcome: 'rate', text: '1.0000000 (USDT-USD)'})
        expect(describeRate(route(['USDC-USDT', 'USDT-USD']), candles, start)).toEqual({outcome: 'rate', text: '0.9500000 (USDC-USDT, USDT-USD)'})
    })
    test('the three cases without a rate', () => {
        expect(describeRate(null, new Map(), start)).toEqual({outcome: 'no rate market', text: 'no rate market'})
        expect(describeRate(route(['USDTUSD']), new Map([['USDTUSD', [candle(0n, 0n)]]]), start)).toEqual({outcome: 'no trade', text: 'no trade (USDTUSD)'})
        expect(describeRate(route(['USDTUSD']), new Map(), start)).toEqual({outcome: 'blank', text: 'blank (USDTUSD)'})
        expect(describeRate(route(['USDTUSD']), new Map([['USDTUSD', null]]), start)).toEqual({outcome: 'blank', text: 'blank (USDTUSD)'})
    })
})
