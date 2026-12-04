import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { timingSafeEqual } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import net from 'node:net'
import { Hono } from 'hono'
import { createRedisCache } from './cache.js'

const MAX_DOWNLOAD_BYTES = Number(process.env.MAX_DOWNLOAD_BYTES || 64 * 1024 * 1024)
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 30_000)
const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg'
const TARGET_LUFS = Number(process.env.TARGET_LUFS || -18)
const ANALYSIS_DURATION_SECONDS = Number(process.env.ANALYSIS_DURATION_SECONDS || 5)
const ANALYSIS_CONCURRENCY = Math.max(1, Number(process.env.ANALYSIS_CONCURRENCY || 10))
const ANALYSIS_QUEUE_LIMIT = Math.max(0, Number(process.env.ANALYSIS_QUEUE_LIMIT || 32))
const ANALYSIS_QUEUE_TIMEOUT_MS = Number(process.env.ANALYSIS_QUEUE_TIMEOUT_MS || 15_000)
const CACHE_OPERATION_TIMEOUT_MS = Number(process.env.CACHE_OPERATION_TIMEOUT_MS || 500)

export const attachSocketErrorHandler = (server, onUnexpectedError = console.error) => {
    server.on('connection', (socket) => {
        socket.on('error', (error) => {
            if (error?.code === 'EPIPE' || error?.code === 'ECONNRESET' || error?.code === 'ERR_STREAM_DESTROYED') return
            onUnexpectedError(error)
        })
    })
    return server
}

export const getAnalysisWindow = (duration) => {
    if (!Number.isFinite(duration)) return { start: 30, duration: ANALYSIS_DURATION_SECONDS }
    const safeDuration = Math.max(0, duration)
    const start = Math.min(30, Math.max(0, safeDuration - ANALYSIS_DURATION_SECONDS))
    return { start, duration: Math.min(ANALYSIS_DURATION_SECONDS, safeDuration - start) }
}

export const createFfmpegArgs = ({ source = 'pipe:0', start = 30, duration = ANALYSIS_DURATION_SECONDS } = {}) => {
    const inputArgs = source === 'pipe:0'
        ? ['-i', source, '-ss', String(start), '-t', String(duration)]
        : ['-ss', String(start), '-t', String(duration), '-i', source]
    const protocolWhitelist = source === 'pipe:0' ? 'pipe,http,https,tcp,tls' : 'http,https,tcp,tls'
    return [
        '-hide_banner', '-loglevel', 'info', '-threads', '1', '-protocol_whitelist', protocolWhitelist, '-rw_timeout', '8000000', '-timeout', '8000000', ...inputArgs,
        '-vn', '-af', 'ebur128=framelog=quiet:peak=true', '-f', 'null', '-',
    ]
}

export const createAnalysisLimiter = ({ concurrency = ANALYSIS_CONCURRENCY, queueLimit = ANALYSIS_QUEUE_LIMIT } = {}) => {
    const maxConcurrency = Math.max(1, Math.floor(concurrency))
    const maxQueue = Math.max(0, Math.floor(queueLimit))
    let active = 0
    const queue = []

    const createRelease = () => {
        let released = false
        return () => {
            if (released) return
            released = true
            active -= 1
            while (queue.length) {
                const next = queue.shift()
                if (next.signal?.aborted) {
                    next.reject(Object.assign(new Error('analysis queue wait was aborted'), { code: 'ANALYSIS_QUEUE_ABORTED' }))
                    continue
                }
                next.signal?.removeEventListener('abort', next.onAbort)
                active += 1
                next.resolve(createRelease())
                break
            }
        }
    }

    const abortError = () => Object.assign(new Error('analysis queue wait was aborted'), { code: 'ANALYSIS_QUEUE_ABORTED' })

    return {
        acquire({ signal } = {}) {
            if (signal?.aborted) return Promise.reject(abortError())
            if (active < maxConcurrency) {
                active += 1
                return Promise.resolve(createRelease())
            }
            if (queue.length >= maxQueue) {
                const error = new Error('analysis queue is full')
                error.code = 'ANALYSIS_QUEUE_FULL'
                return Promise.reject(error)
            }
            return new Promise((resolve, reject) => {
                const entry = { resolve, reject, signal, onAbort: undefined }
                entry.onAbort = () => {
                    const index = queue.indexOf(entry)
                    if (index >= 0) queue.splice(index, 1)
                    reject(abortError())
                }
                signal?.addEventListener('abort', entry.onAbort, { once: true })
                queue.push(entry)
            })
        },
    }
}

const round4 = (value) => Math.round(value * 10000) / 10000

const withTimeout = (operation, timeoutMs) => {
    let timer
    return Promise.race([
        operation,
        new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('cache operation timed out'), { code: 'CACHE_TIMEOUT' })), timeoutMs) }),
    ]).finally(() => clearTimeout(timer))
}

export const parseEbur128Summary = (stderr) => {
    const lufsMatch = String(stderr).match(/Integrated loudness:[\s\S]*?\bI:\s*(-?\d+(?:\.\d+)?)\s*LUFS/i)
    const truePeakMatch = String(stderr).match(/True peak:[\s\S]*?\bPeak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/i)
    if (!lufsMatch) return undefined
    const lufs = Number(lufsMatch[1])
    const truePeak = truePeakMatch ? Number(truePeakMatch[1]) : undefined
    return {
        lufs: round4(lufs),
        ...(truePeak === undefined ? {} : { truePeak: round4(truePeak), peak: round4(10 ** (truePeak / 20)) }),
    }
}

export const parseFfmpegDuration = (stderr) => {
    const match = String(stderr).match(/\bDuration:\s*(\d+):([0-5]\d):([0-5]\d(?:\.\d+)?)/)
    return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : undefined
}

const loudnessFromSummaries = (summaries) => {
    if (!summaries.length) return undefined
    const levels = summaries.map((summary) => summary.lufs).sort((left, right) => left - right)
    const middle = Math.floor(levels.length / 2)
    const lufs = levels.length % 2 ? levels[middle] : (levels[middle - 1] + levels[middle]) / 2
    const gain = round4(TARGET_LUFS - lufs)
    const peak = Math.max(...summaries.map((summary) => summary.peak))
    return { gain, peak: round4(peak) }
}

const isUsableSummary = (summary) => Number.isFinite(summary?.lufs) && summary.lufs > -70 && Number.isFinite(summary?.peak)

export const analyzeSamples = async (measure) => {
    const first = await measure({ start: 20, duration: ANALYSIS_DURATION_SECONDS })
    const trackDuration = first?.duration
    if (Number.isFinite(trackDuration) && trackDuration < 20 + ANALYSIS_DURATION_SECONDS) {
        if (trackDuration <= 0) return undefined
        const entire = await measure({ start: 0, duration: trackDuration })
        return loudnessFromSummaries(isUsableSummary(entire) ? [entire] : [])
    }

    const summaries = []
    if (isUsableSummary(first)) summaries.push(first)
    let starts = [60, 120]
    if (Number.isFinite(trackDuration) && trackDuration < 120 + ANALYSIS_DURATION_SECONDS) {
        const span = Math.max(0, trackDuration - ANALYSIS_DURATION_SECONDS)
        starts = [0.2, 0.8, 0.5].map((fraction) => Math.round(span * fraction))
            .filter((start, index, values) => start >= 0 && start !== 20 && Math.abs(start - 20) >= ANALYSIS_DURATION_SECONDS * 2 && values.indexOf(start) === index)
            .slice(0, 2)
    }
    const later = await Promise.all(starts.map((start) => measure({ start, duration: ANALYSIS_DURATION_SECONDS })))
    summaries.push(...later.filter(isUsableSummary))
    if (!summaries.length) {
        const fallback = await measure({ start: 0, duration: ANALYSIS_DURATION_SECONDS })
        if (isUsableSummary(fallback)) summaries.push(fallback)
    }
    return loudnessFromSummaries(summaries)
}

export const extractAudioUrl = (requestUrl) => {
    const raw = String(requestUrl || '')
    try {
        const parsed = new URL(raw, 'http://localhost')
        const fromQuery = parsed.searchParams.get('url')
        if (fromQuery) return fromQuery
    } catch {
        // fallback below
    }
    const match = /(?:^|[?&])url=([^#]+)/.exec(raw)
    if (!match) return ''
    const rawValue = match[1]
    try { return decodeURIComponent(rawValue) } catch { return rawValue }
}

const isBlockedIp = (ip) => {
    const raw = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
    if (!raw) return true
    let addr = raw
    if (raw.startsWith('::ffff:')) {
        const tail = raw.slice(7)
        if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) addr = tail
        else {
            const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail)
            if (hexMatch) {
                const hi = parseInt(hexMatch[1], 16)
                const lo = parseInt(hexMatch[2], 16)
                addr = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
            }
        }
    }
    if (net.isIPv4(addr)) {
        const [a, b] = addr.split('.').map(Number)
        return a === 0 || a === 10 || a === 127
            || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168)
            || (a === 169 && b === 254)
            || (a === 100 && b >= 64 && b <= 127)
            || a >= 224
    }
    if (net.isIPv6(addr)) {
        if (addr === '::1' || addr === '::') return true
        return /^(fc|fd|fe[89ab]|ff)/i.test(addr)
    }
    return true
}

const assertSafePublicAudioUrl = async (rawUrl, allowPrivateUrls = process.env.ALLOW_PRIVATE_URLS === 'true') => {
    const parsed = new URL(rawUrl)
    if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw Object.assign(new Error('only direct http and https audio URLs are supported'), { status: 400 })
    }
    if (allowPrivateUrls) return parsed
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal' || host === 'metadata.goog') {
        throw Object.assign(new Error('blocked private or metadata host'), { status: 403 })
    }
    if (net.isIP(host)) {
        if (isBlockedIp(host)) throw Object.assign(new Error('blocked private IP'), { status: 403 })
        return parsed
    }
    const records = await dnsLookup(host, { all: true })
    if (!records.length || records.some((r) => isBlockedIp(r.address))) {
        throw Object.assign(new Error('blocked private DNS target'), { status: 403 })
    }
    return parsed
}

const isAuthorizedToken = (authHeader, expectedToken) => {
    if (!expectedToken) return true
    if (!authHeader || !authHeader.startsWith('Bearer ')) return false
    const provided = authHeader.slice(7).trim()
    const a = Buffer.from(provided, 'utf8')
    const b = Buffer.from(expectedToken, 'utf8')
    return a.length === b.length && timingSafeEqual(a, b)
}

export const describeRequestError = (error) => {
    const cause = error?.cause
    const detail = cause?.code || cause?.message
    return detail ? `${error?.message || 'request failed'} (${detail})` : error?.message || 'request failed'
}

export const fetchAudioResponse = async (target, options = {}) => {
    let current = await assertSafePublicAudioUrl(target, options.allowPrivateUrls)
    let headers = options.headers || { 'User-Agent': process.env.UPSTREAM_USER_AGENT || 'meting-api-audio-loudness/1.0' }
    for (let redirect = 0; redirect <= 5; redirect += 1) {
        const response = await fetch(current, { ...options, headers, redirect: 'manual' })
        if (response.status < 300 || response.status >= 400) return response
        const location = response.headers.get('location')
        if (!location) return response
        current = await assertSafePublicAudioUrl(new URL(location, current).toString(), options.allowPrivateUrls)
        headers = { 'User-Agent': 'meting-api-audio-loudness/1.0', Connection: 'close' }
    }
    throw new Error('too many audio redirects')
}

const isClosedStdinError = (error) => error?.code === 'EPIPE' || error?.code === 'ERR_STREAM_DESTROYED'

const endStdin = (stdin, value) => new Promise((resolve, reject) => {
    let settled = false
    let fallback
    const finish = (error) => {
        if (settled) return
        settled = true
        if (fallback) clearImmediate(fallback)
        if (!error || isClosedStdinError(error)) resolve()
        else reject(error)
    }
    const onError = (error) => finish(error)
    stdin.on?.('error', onError)
    stdin.once?.('close', () => stdin.removeListener?.('error', onError))
    try {
        stdin.end(value, finish)
        fallback = setImmediate(finish)
    } catch (error) {
        finish(error)
    }
})

export const pipeResponseToStdin = async (response, stdin, maxBytes = MAX_DOWNLOAD_BYTES) => {
    const reader = response.body?.getReader()
    if (!reader) {
        const buffer = Buffer.from(await response.arrayBuffer())
        if (buffer.length > maxBytes) throw new Error(`audio exceeds ${maxBytes} bytes`)
        await endStdin(stdin, buffer)
        return
    }
    let size = 0
    let finished = false
    let stopped = false
    let streamError
    const onError = (error) => {
        if (error?.code === 'EPIPE' || error?.code === 'ERR_STREAM_DESTROYED') stopped = true
        else streamError = error
    }
    stdin.on?.('error', onError)
    try {
        while (true) {
            if (stopped || streamError) break
            const { done, value } = await reader.read()
            if (done) {
                finished = true
                break
            }
            size += value.byteLength
            if (size > maxBytes) throw new Error(`audio exceeds ${maxBytes} bytes`)
            if (!stdin.write(Buffer.from(value))) {
                await new Promise((resolve) => {
                    const cleanup = () => {
                        stdin.removeListener?.('drain', onDone)
                        stdin.removeListener?.('close', onDone)
                        stdin.removeListener?.('error', onDone)
                    }
                    const onDone = () => {
                        cleanup()
                        resolve()
                    }
                    stdin.once?.('drain', onDone)
                    stdin.once?.('close', onDone)
                    stdin.once?.('error', onDone)
                })
            }
        }
    } finally {
        if (!finished) await reader.cancel().catch(() => {})
        reader.releaseLock()
        stdin.removeListener?.('error', onError)
    }
    if (streamError) throw streamError
    if (stopped) return
    await endStdin(stdin)
}

const MAX_STDERR_CHARS = 64 * 1024

const analyzeWithFfmpeg = (input, window, signal) => new Promise((resolve, reject) => {
    const isUrl = typeof input === 'string'
    const child = spawn(FFMPEG_BIN, createFfmpegArgs({ ...window, ...(isUrl ? { source: input } : {}) }), { stdio: ['pipe', 'pipe', 'pipe'] })
    let stderr = ''
    let settled = false
    let killTimer
    const onAbort = () => {
        try { child.kill('SIGTERM') } catch {}
        killTimer = setTimeout(() => {
            try { child.kill('SIGKILL') } catch {}
        }, 2000)
        killTimer.unref?.()
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })

    child.stderr.on('data', (chunk) => {
        stderr += chunk.toString()
        if (stderr.length > MAX_STDERR_CHARS) stderr = stderr.slice(-MAX_STDERR_CHARS)
    })
    child.stdout.resume()
    child.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        signal?.removeEventListener('abort', onAbort)
        reject(err)
    })
    child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        signal?.removeEventListener('abort', onAbort)
        if (signal?.aborted) {
            reject(Object.assign(new Error('ffmpeg aborted'), { name: 'AbortError' }))
        } else if (code !== 0) {
            reject(Object.assign(new Error(`ffmpeg exited with code ${code}`), { status: 422 }))
        } else {
            resolve({ ...parseEbur128Summary(stderr), duration: parseFfmpegDuration(stderr) })
        }
    })
    if (isUrl) return
    const inputPromise = Buffer.isBuffer(input)
        ? endStdin(child.stdin, input)
        : pipeResponseToStdin(input, child.stdin)
    inputPromise.catch((error) => {
        if (isClosedStdinError(error)) return
        child.stdin.destroy(error)
        try { child.kill('SIGTERM') } catch {}
        if (!settled) {
            settled = true
            clearTimeout(killTimer)
            signal?.removeEventListener('abort', onAbort)
            reject(error)
        }
    })
})

export const analyzeBuffer = async (buffer, contentType = '') => {
    const loudness = loudnessFromSummaries([await analyzeWithFfmpeg(buffer, getAnalysisWindow())].filter(isUsableSummary))
    return { loudness, decoder: 'ffmpeg', contentType }
}

export const analyzeResponse = async (response, contentType = '') => {
    const loudness = loudnessFromSummaries([await analyzeWithFfmpeg(response, getAnalysisWindow())].filter(isUsableSummary))
    return { loudness, decoder: 'ffmpeg', contentType }
}

export const analyzeUrl = async (url, signal, contentType = '') => {
    const loudness = await analyzeSamples((window) => analyzeWithFfmpeg(url, window, signal))
    return { loudness, decoder: 'ffmpeg', contentType }
}

export const createApp = ({ cache = createRedisCache(), limiter = createAnalysisLimiter(), analyze = analyzeUrl, cacheTimeoutMs = CACHE_OPERATION_TIMEOUT_MS, allowPrivateUrls = process.env.ALLOW_PRIVATE_URLS === 'true' || analyze !== analyzeUrl } = {}) => {
    const app = new Hono()
    const inFlight = new Map()
    app.get('/healthz', (c) => c.json({ ok: true }))
    app.get('/analyze', async (c) => {
        const expectedToken = String(process.env.LOUDNESS_API_TOKEN || '').trim()
        if (!isAuthorizedToken(c.req.header('Authorization'), expectedToken)) {
            return c.json({ error: 'unauthorized' }, 401)
        }
        const url = extractAudioUrl(c.req.url) || c.req.query('url')
        if (!url) return c.json({ error: 'url is required' }, 400)
        let parsed
        try { parsed = await assertSafePublicAudioUrl(url, allowPrivateUrls) } catch (err) {
            return c.json({ error: err?.message || 'url must be valid' }, err?.status || 400)
        }
        const songId = c.req.query('id') || c.req.query('songId')
        const key = songId ? String(songId).trim() : ''
        const requestKey = key || parsed.toString()
        const existing = inFlight.get(requestKey)
        const execute = async () => {
            if (songId) {
                try {
                    const cached = await withTimeout(cache.get(songId), cacheTimeoutMs)
                    if (cached?.loudness) return { ...cached, source: 'cache', cacheHit: true }
                } catch (error) { console.warn('[AudioLoudness] Redis read skipped:', error?.message || error) }
            }
            const queueController = new AbortController()
            const queueTimeout = setTimeout(() => queueController.abort(), ANALYSIS_QUEUE_TIMEOUT_MS)
            let release
            try {
                release = await limiter.acquire({ signal: queueController.signal })
            } finally {
                clearTimeout(queueTimeout)
            }
            const controller = new AbortController()
            const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
            try {
                const result = await analyze(parsed.toString(), controller.signal)
                if (!result.loudness) throw Object.assign(new Error('unable to decode audio'), { status: 422 })
                const payload = { loudness: result.loudness, source: 'url', decoder: result.decoder, cacheHit: false }
                if (songId) {
                    try { await withTimeout(cache.set(songId, payload), cacheTimeoutMs) } catch (error) { console.warn('[AudioLoudness] Redis write skipped:', error?.message || error) }
                }
                return payload
            } finally {
                clearTimeout(timeout)
                release()
            }
        }
        const task = existing || (key && cache.withLock ? cache.withLock(key, execute) : execute())
        if (!existing) inFlight.set(requestKey, task)
        try {
            return c.json(await task, 200)
        } catch (error) {
            if (error?.code === 'ANALYSIS_QUEUE_FULL') return c.json({ error: 'analysis queue is full' }, 429)
            if (error?.code === 'ANALYSIS_QUEUE_ABORTED') return c.json({ error: 'analysis queue wait timed out' }, 429)
            if (error?.code === 'CACHE_LOCK_TIMEOUT') return c.json({ error: 'analysis is busy, please retry' }, 503)
            const message = error?.name === 'AbortError' ? 'audio download timed out' : describeRequestError(error)
            return c.json({ error: message }, error?.status || 502)
        } finally {
            if (inFlight.get(requestKey) === task) inFlight.delete(requestKey)
        }
    })
    return app
}

export const app = createApp()
