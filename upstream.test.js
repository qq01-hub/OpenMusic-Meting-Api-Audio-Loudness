import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createAnalysisLimiter, createFfmpegArgs, describeRequestError, extractAudioUrl, fetchAudioResponse, getAnalysisWindow, parseEbur128Summary, pipeResponseToStdin } from './server.js'
import * as server from './server.js'

test('samples separate parts of a long song and uses median loudness with the highest true peak', async () => {
    const starts = []
    const summaries = new Map([
        [20, { lufs: -25, peak: 0.2, duration: 180 }],
        [60, { lufs: -15, peak: 0.6 }],
        [120, { lufs: -14, peak: 0.8 }],
    ])
    const loudness = await server.analyzeSamples(async (window) => {
        starts.push(window.start)
        assert.equal(window.duration, 5)
        return summaries.get(window.start)
    })

    assert.deepEqual(starts, [20, 60, 120])
    assert.deepEqual(loudness, { gain: -3, peak: 0.8 })
})

test('measures independent later samples concurrently', async () => {
    let active = 0
    let maxActive = 0
    await server.analyzeSamples(async ({ start }) => {
        if (start === 20) return { lufs: -20, peak: 0.4, duration: 180 }
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 10))
        active -= 1
        return { lufs: -18, peak: 0.5 }
    })

    assert.equal(maxActive, 2)
})

test('distributes later samples across a shorter song instead of seeking past its end', async () => {
    const starts = []
    const loudness = await server.analyzeSamples(async (window) => {
        starts.push(window.start)
        return { lufs: -16, peak: 0.5, duration: 50 }
    })

    assert.deepEqual(starts, [20, 9, 36])
    assert.deepEqual(loudness, { gain: -2, peak: 0.5 })
})

test('falls back to a full short song when the first sample starts beyond its end', async () => {
    const windows = []
    const loudness = await server.analyzeSamples(async (window) => {
        windows.push(window)
        return window.start === 20 ? { duration: 12 } : { lufs: -14, peak: 0.5 }
    })

    assert.deepEqual(windows, [{ start: 20, duration: 5 }, { start: 0, duration: 12 }])
    assert.deepEqual(loudness, { gain: -4, peak: 0.5 })
})

test('ignores silent windows rather than applying an extreme gain', async () => {
    const loudness = await server.analyzeSamples(async ({ start }) => ({
        lufs: start === 20 ? -70 : -14,
        peak: start === 20 ? undefined : 0.5,
        duration: 180,
    }))

    assert.deepEqual(loudness, { gain: -4, peak: 0.5 })
})

test('returns the un-gained true peak linear value, not the gained one', async () => {
    const loudness = await server.analyzeSamples(async () => ({ lufs: -28, peak: 0.4, duration: 180 }))

    assert.equal(loudness.gain, 10)
    assert.equal(loudness.peak, 0.4)
})

test('rejects work when the analysis queue is full', async () => {
    const limiter = createAnalysisLimiter({ concurrency: 1, queueLimit: 0 })
    const release = await limiter.acquire()
    await assert.rejects(limiter.acquire(), (error) => error.code === 'ANALYSIS_QUEUE_FULL')
    release()
})

test('cancels a request that times out while waiting for a worker', async () => {
    const limiter = createAnalysisLimiter({ concurrency: 1, queueLimit: 1 })
    const release = await limiter.acquire()
    const controller = new AbortController()
    const queued = limiter.acquire({ signal: controller.signal })
    controller.abort()
    await assert.rejects(queued, (error) => error.code === 'ANALYSIS_QUEUE_ABORTED')
    release()
    const nextRelease = await limiter.acquire()
    nextRelease()
})

test('limits a requested FFmpeg window to its configured length', () => {
    assert.deepEqual(createFfmpegArgs({ source: 'https://cdn.example/audio.mp3' }), [
        '-hide_banner', '-loglevel', 'info', '-threads', '1', '-protocol_whitelist', 'http,https,tcp,tls', '-rw_timeout', '8000000', '-timeout', '8000000', '-ss', '30', '-t', '5', '-i', 'https://cdn.example/audio.mp3',
        '-vn', '-af', 'ebur128=framelog=quiet:peak=true', '-f', 'null', '-',
    ])
})

test('uses the configured window for a long track', () => {
    assert.deepEqual(getAnalysisWindow(180), { start: 30, duration: 5 })
})

test('starts at zero when the track is shorter than the analysis window', () => {
    assert.deepEqual(getAnalysisWindow(3), { start: 0, duration: 3 })
})

test('reads a finite media duration from FFmpeg input metadata', () => {
    assert.equal(server.parseFfmpegDuration('Duration: 00:02:13.57, start: 0.000000'), 133.57)
    assert.equal(server.parseFfmpegDuration('Duration: N/A, start: 0.000000'), undefined)
})

test('parses integrated LUFS and true peak from ebur128 output', () => {
    const summary = parseEbur128Summary(`
Integrated loudness:
    I:         -14.2 LUFS
    Threshold: -24.2 LUFS
True peak:
    Peak:       -1.0 dBFS
`)
    assert.deepEqual(summary, { lufs: -14.2, truePeak: -1, peak: 0.8913 })
})

test('extracts an encoded direct song URL', () => {
    const audioUrl = 'https://cdn.example.com/audio/song-001.mp3'
    const requestUrl = `http://localhost:3100/analyze?id=test-001&url=${encodeURIComponent(audioUrl)}`
    assert.equal(extractAudioUrl(requestUrl), audioUrl)
})

test('keeps the network error cause in the response message', () => {
    assert.equal(describeRequestError(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } })), 'fetch failed (ECONNRESET)')
})

test('follows a direct audio redirect without forwarding headers', async () => {
    const calls = []
    const fakeFetch = async (url, options) => {
        calls.push({ url: String(url), options })
        if (calls.length === 1) return new Response(null, { status: 302, headers: { location: 'https://cdn.example/audio.mp3' } })
        return new Response('audio', { status: 200 })
    }
    const originalFetch = globalThis.fetch
    globalThis.fetch = fakeFetch
    try {
        const response = await fetchAudioResponse('https://cdn.example/audio.mp3')
        assert.equal(response.status, 200)
        assert.equal(calls[1].options.headers.Authorization, undefined)
    } finally { globalThis.fetch = originalFetch }
})

test('sends a user agent on the initial audio request', async () => {
    const calls = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (url, options) => {
        calls.push({ url: String(url), options })
        return new Response('audio', { status: 200 })
    }
    try {
        await fetchAudioResponse('https://cdn.example/audio.mp3')
        assert.equal(calls[0].options.headers['User-Agent'], 'meting-api-audio-loudness/1.0')
    } finally { globalThis.fetch = originalFetch }
})

test('pipes each downloaded chunk before the response is fully read', async () => {
    let firstChunkWritten = false
    let secondChunkRequested = false
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array([1]))
        },
        async pull(controller) {
            if (secondChunkRequested) return
            secondChunkRequested = true
            while (!firstChunkWritten) await new Promise((resolve) => setTimeout(resolve, 1))
            controller.enqueue(new Uint8Array([2]))
            controller.close()
        },
    })
    const writes = []
    const stdin = {
        write(chunk) {
            writes.push(Buffer.from(chunk))
            firstChunkWritten = true
            return true
        },
        end() { writes.push('end') },
    }

    await pipeResponseToStdin({ body }, stdin)

    assert.deepEqual(writes, [Buffer.from([1]), Buffer.from([2]), 'end'])
})

test('does not crash when ffmpeg closes stdin early', async () => {
    const stdin = new EventEmitter()
    stdin.write = () => {
        process.nextTick(() => stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })))
        return true
    }
    stdin.end = () => {}
    const body = new ReadableStream({
        async pull(controller) {
            controller.enqueue(new Uint8Array([1]))
            await new Promise((resolve) => setTimeout(resolve, 5))
            controller.close()
        },
    })

    await pipeResponseToStdin({ body }, stdin)
})

test('does not crash when stdin closes during a buffered end', async () => {
    const stdin = new EventEmitter()
    stdin.end = () => {
        process.nextTick(() => stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })))
    }

    await pipeResponseToStdin({ arrayBuffer: async () => Uint8Array.from([1]).buffer }, stdin)
})

test('does not crash when stdin closes while ending a streamed response', async () => {
    const stdin = new EventEmitter()
    stdin.write = () => true
    stdin.end = () => {
        process.nextTick(() => stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })))
    }

    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array([1]))
            controller.close()
        },
    })

    await pipeResponseToStdin({ body }, stdin)
})
