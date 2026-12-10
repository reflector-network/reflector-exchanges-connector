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

describe('the most recent rate', () => {
    const min = n => start + n * 60
    //10,000 units of the coin in the minute being converted
    const asset = [candle(10000n, 7n, min(0))]
    const rate = (numerator, denominator, age) => ({outcome: 'rate', numerator, denominator, age})
    //what a candle holds, to check that nothing given to the conversion is changed
    const contents = candles => candles.map(c => [c.ts, c.volume, c.quoteVolume, c.completed])

    test('a silent minute uses the latest earlier rate', () => {
        const rates = [candle(9990n, 10000n, min(-12)), candle(9980n, 10000n, min(-5)), candle(0n, 0n, min(0))]
        expect(getRate([rates], min(0))).toEqual(rate(9980n, 10000n, 5))
        expect(convertCandles(asset, [rates])[0].volume).toBe(9980n)
    })
    test('the latest earlier rate wins whatever the order of the candles', () => {
        const older = candle(9990n, 10000n, min(-12))
        const latest = candle(9980n, 10000n, min(-5))
        const silent = candle(0n, 0n, min(0))
        //the older one last, then the older one first: minute -5 either way
        for (const rates of [[silent, latest, older], [older, latest, silent]]) {
            expect(getRate([rates], min(0))).toEqual(rate(9980n, 10000n, 5))
            expect(convertCandles(asset, [rates])[0].volume).toBe(9980n)
        }
    })
    test('the minute\'s own rate wins', () => {
        const rates = [candle(9990n, 10000n, min(-12)), candle(9980n, 10000n, min(-5)), candle(9970n, 10000n, min(0))]
        expect(getRate([rates], min(0))).toEqual(rate(9970n, 10000n, 0))
        expect(convertCandles(asset, [rates])[0].volume).toBe(9970n)
    })
    test('a rate exactly 15 minutes old is used, 16 is not', () => {
        const fifteen = [candle(9990n, 10000n, min(-15)), candle(0n, 0n, min(0))]
        expect(getRate([fifteen], min(0))).toEqual(rate(9990n, 10000n, 15))
        expect(convertCandles(asset, [fifteen])[0].volume).toBe(9990n)
        const sixteen = [candle(9990n, 10000n, min(-16)), candle(0n, 0n, min(0))]
        expect(getRate([sixteen], min(0))).toEqual({outcome: 'no trade'})
        expect(convertCandles(asset, [sixteen])[0]).toBe(asset[0])
    })
    test('the limit is a parameter', () => {
        const rates = [candle(9990n, 10000n, min(-12)), candle(0n, 0n, min(0))]
        expect(getRate([rates], min(0), 5)).toEqual({outcome: 'no trade'})
        expect(getRate([rates], min(0), 15)).toEqual(rate(9990n, 10000n, 12))
        expect(getRate([rates], min(0), 0)).toEqual({outcome: 'no trade'})
        //the conversion and the log line pass it on
        expect(convertCandles(asset, [rates], 5)[0]).toBe(asset[0])
        expect(convertCandles(asset, [rates], 15)[0].volume).toBe(9990n)
        const route = [{market: {symbol: 'USDTUSD'}}]
        expect(describeRate(route, new Map([['USDTUSD', rates]]), min(0), 5)).toEqual({outcome: 'no trade', text: 'no trade (USDTUSD)'})
    })
    test('an earlier candle that is unconfirmed or without a trade is passed over', () => {
        //listed out of order: the candles are matched by timestamp
        const rates = [
            candle(0n, 0n, min(0)),
            candle(9980n, 10000n, min(-3), false),
            candle(0n, 0n, min(-4)),
            candle(9985n, 0n, min(-6)),
            candle(0n, 10000n, min(-7)),
            candle(9990n, 10000n, min(-9))
        ]
        const before = contents(rates)
        expect(getRate([rates], min(0))).toEqual(rate(9990n, 10000n, 9))
        expect(convertCandles(asset, [rates])[0].volume).toBe(9990n)
        //the candles given are neither changed nor reordered
        expect(contents(rates)).toEqual(before)
        expect(contents(asset)).toEqual([[min(0), 10000n, 7n, true]])
    })
    test('a later minute is never used', () => {
        expect(getRate([[candle(0n, 0n, min(0)), candle(9990n, 10000n, min(1))]], min(0))).toEqual({outcome: 'no trade'})
    })
    test('blank stays blank', () => {
        const earlier = candle(9990n, 10000n, min(-5))
        for (const entry of [null, [earlier], [earlier, candle(0n, 0n, min(0), false)]]) {
            expect(getRate([entry], min(0))).toEqual({outcome: 'blank'})
            expect(convertCandles(asset, [entry])[0].volume).toBe(0n)
        }
    })
    test('two steps look back to one minute in which both markets traded', () => {
        const cross = [candle(2n, 3n, min(-2)), candle(4n, 5n, min(-7)), candle(0n, 0n, min(0))]
        const own = [candle(0n, 0n, min(-2)), candle(3n, 2n, min(-7)), candle(5n, 5n, min(0))]
        //minute -7: 4 x 3 dollars for 5 x 2 coins; minute -2 is passed over, the own market had no trade then
        expect(getRate([cross, own], min(0))).toEqual(rate(12n, 10n, 7))
        expect(convertCandles(asset, [cross, own])[0].volume).toBe(12000n)
    })
    test('each minute looks back from itself', () => {
        const rates = [candle(9990n, 10000n, min(-70)), candle(0n, 0n, min(0)), candle(0n, 0n, min(15))]
        expect(getRate([rates], min(0))).toEqual({outcome: 'no trade'})
        expect(getRate([rates], min(15))).toEqual({outcome: 'no trade'})
        const later = [...rates, candle(9980n, 10000n, min(10))]
        expect(getRate([later], min(0))).toEqual({outcome: 'no trade'})
        expect(getRate([later], min(15))).toEqual(rate(9980n, 10000n, 5))
    })
    test.each([[-1], [1.5], ['60']])('a bad limit is refused: %p', lookback => {
        const rates = [candle(9990n, 10000n, min(-12)), candle(0n, 0n, min(0))]
        const message = 'lookback should be a whole number of minutes'
        expect(() => getRate([rates], min(0), lookback)).toThrow(message)
        expect(() => convertCandles(asset, [rates], lookback)).toThrow(message)
        expect(() => describeRate([{market: {symbol: 'USDTUSD'}}], new Map([['USDTUSD', rates]]), min(0), lookback)).toThrow(message)
    })
    test('the text of the log line says how old the rate is', () => {
        const route = [{market: {symbol: 'USDTUSD'}}]
        const old = new Map([['USDTUSD', [candle(9990n, 10000n, min(-12)), candle(0n, 0n, min(0))]]])
        expect(describeRate(route, old, min(0))).toEqual({outcome: 'rate', text: '0.9990000 (USDTUSD, 12 min old)'})
        const own = new Map([['USDTUSD', [candle(9990n, 10000n, min(-12)), candle(9970n, 10000n, min(0))]]])
        expect(describeRate(route, own, min(0))).toEqual({outcome: 'rate', text: '0.9970000 (USDTUSD)'})
    })
})

describe('the rate for the log', () => {
    test('getRate returns the two amounts, never a number', () => {
        expect(getRate([[candle(28600000n, 30000000n)]], start)).toEqual({outcome: 'rate', numerator: 28600000n, denominator: 30000000n, age: 0})
        expect(getRate([[candle(2n, 3n)], [candle(3n, 2n)]], start)).toEqual({outcome: 'rate', numerator: 6n, denominator: 6n, age: 0})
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
    test('10. a market of the route that is not tradable', () => {
        const candles = new Map([['USDC-USDT', [candle(9500000000n, 10000000000n)]], ['USDT-USD', [candle(5n, 5n)]]])
        expect(describeRate(route(['USDTUSD']), new Map(), start, 60, new Map([['USDTUSD', false]]))).toEqual({outcome: 'not tradable', text: 'not tradable (USDTUSD)'})
        expect(describeRate(route(['USDC-USDT', 'USDT-USD']), candles, start, 60, new Map([['USDC-USDT', true], ['USDT-USD', false]]))).toEqual({outcome: 'not tradable', text: 'not tradable (USDT-USD)'})
        expect(describeRate(route(['USDC-USDT', 'USDT-USD']), candles, start, 60, new Map([['USDC-USDT', false], ['USDT-USD', false]]))).toEqual({outcome: 'not tradable', text: 'not tradable (USDC-USDT, USDT-USD)'})
        expect(describeRate(route(['USDT-USD']), candles, start, 60, new Map([['USDT-USD', undefined]]))).toEqual({outcome: 'rate', text: '1.0000000 (USDT-USD)'})
        expect(describeRate(null, new Map(), start, 60, new Map())).toEqual({outcome: 'no rate market', text: 'no rate market'})
    })
})
