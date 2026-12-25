import { describe, expect, test } from 'bun:test'
import { afterDone, ASK_WAIT, askWhen, dictate, heard, liveSession, micError, MIC, SAY, sounds, SOUND_WAIT, wholeLive, type Phase } from './dictation.ts'

// SHEP-10: a failed transcription used to come back as no words at all, so nothing landed in the box and nothing said why
describe('what the service answered to a recording', () => {
  test('its words', () => {
    expect(heard(200, JSON.stringify({ text: 'add a dark mode' }))).toEqual({ text: 'add a dark mode' })
    expect(heard(200, JSON.stringify({ text: '' }))).toEqual({ text: '' })
  })
  test("the service's own reason when it couldn't write it down", () => {
    expect(heard(400, JSON.stringify({ error: 'Dictation needs an ElevenLabs key: add it in Settings › Voice.' }))).toEqual({ error: 'Dictation needs an ElevenLabs key: add it in Settings › Voice.' })
  })
  test('a page that is not its answer (a proxy, a crash) or no answer at all is an error, never empty words', () => {
    expect(heard(502, '<html>Bad gateway</html>')).toEqual({ error: "Shepherdr couldn't write it down (error 502)." })
    expect(heard(200, '{}')).toEqual({ error: "Shepherdr couldn't write it down (error 200)." })
    expect(heard(0, '')).toEqual({ error: "Shepherdr couldn't be reached." })
  })
  test('a blocked microphone says how to allow it', () => {
    expect(micError({ name: 'NotAllowedError' })).toContain('allow it')
    expect(micError(new Error('x'))).toBe('The microphone couldn’t start.')
  })
})

// SHEP-63: the words are written live while you speak; Done only asks for the last ones
describe('the live words', () => {
  const fakeSocket = () => {
    const s: any = { readyState: 0, sent: [] as any[], url: '', send(m: string) { s.sent.push(JSON.parse(m)) }, close() { s.readyState = 3 } }
    const make = (url: string) => { s.url = url; return s as WebSocket }
    const open = () => { s.readyState = 1; s.onopen?.() }
    const say = (m: object) => s.onmessage?.({ data: JSON.stringify(m) })
    return { s, make, open, say }
  }
  test("audio before the socket opens is kept, then sent; Done's commit brings the last words", async () => {
    const f = fakeSocket()
    const live = liveSession(Promise.resolve('tok'), f.make)
    await Bun.sleep(0)
    live.send(new Uint8Array([1, 0, 2, 0]))
    expect(f.s.sent.length).toBe(0)
    f.open()
    expect(f.s.url).toContain('token=tok')
    expect(f.s.sent[0].audio_base_64).toBe(Buffer.from([1, 0, 2, 0]).toString('base64'))
    f.say({ message_type: 'committed_transcript', text: 'Add a' })
    const words = live.finish(1000)
    expect(f.s.sent.at(-1).commit).toBe(true)
    f.say({ message_type: 'committed_transcript', text: 'cancel button.' })
    expect(await words).toBe('Add a cancel button.')
  })
  test('3: nothing is shown while you speak; the socket asks for written text with the person’s words (SHEP-334)', async () => {
    const f = fakeSocket()
    const live = liveSession(Promise.resolve('tok'), f.make, ['root', 'vm-demo'])
    await Bun.sleep(0)
    f.open()
    const u = new URL(f.s.url)
    expect(u.searchParams.get('no_verbatim')).toBe('true')
    expect(u.searchParams.getAll('keyterms')).toEqual(expect.arrayContaining(['Shepherdr', 'herdr-core', 'root', 'vm-demo']))
    // partials only run underneath: the session has no way to show them
    f.say({ message_type: 'partial_transcript', text: 'Add a can' })
    expect(Object.keys(live)).not.toContain('words')
  })
  test('no token, a dropped socket or no answer in time: null, so the recording is uploaded', async () => {
    expect(await liveSession(Promise.resolve(null), fakeSocket().make).finish(50)).toBe(null)
    const f = fakeSocket()
    const live = liveSession(Promise.resolve('tok'), f.make)
    await Bun.sleep(0)
    f.open()
    f.s.onclose()
    expect(live.broken).toBe(true)
    expect(await live.finish(50)).toBe(null)
    const g = fakeSocket()
    const slow = liveSession(Promise.resolve('tok'), g.make)
    await Bun.sleep(0)
    g.open()
    expect(await slow.finish(30)).toBe(null)
  })
})

// SHEP-307: on a phone the microphone's tap gave the live session no audio, so it answered with no words, and that empty
// answer was taken as the result: the recording was never uploaded and the box got nothing, with nothing said
describe('after Done', () => {
  const upload = (r: { text: string } | { error: string }) => {
    const calls: number[] = []
    return { calls, f: async () => { calls.push(1); return r } }
  }
  test('live words that say something are the result, and nothing is uploaded', async () => {
    const u = upload({ text: 'from the upload' })
    const how: string[] = []
    expect(await afterDone(async () => ' Add a button. ', u.f, undefined, (h) => how.push(h))).toEqual({ text: 'Add a button.' })
    expect(u.calls.length).toBe(0)
    expect(how).toEqual(['live'])
  })
  test('an empty live answer falls back to uploading the recording', async () => {
    for (const empty of ['', '   ']) {
      const u = upload({ text: 'Add a dark mode.' })
      const how: string[] = []
      expect(await afterDone(async () => empty, u.f, undefined, (h) => how.push(h))).toEqual({ text: 'Add a dark mode.' })
      expect(u.calls.length).toBe(1)
      expect(how).toEqual(['upload'])
    }
  })
  test('no live words, a failed or a thrown live session: the upload', async () => {
    expect(await afterDone(null, upload({ text: 'a' }).f)).toEqual({ text: 'A.' })
    expect(await afterDone(async () => null, upload({ text: 'b' }).f)).toEqual({ text: 'B.' })
    expect(await afterDone(() => Promise.reject(new Error('socket')), upload({ text: 'c' }).f)).toEqual({ text: 'C.' })
  })
  test('an empty final result says nothing was heard, never nothing at all', async () => {
    expect(await afterDone(async () => '', upload({ text: '' }).f)).toEqual({ error: SAY.silence })
    expect(await afterDone(null, upload({ text: ' ' }).f)).toEqual({ error: SAY.silence })
  })
  test("the upload's own failure is what is said", async () => {
    const key = 'Dictation needs an ElevenLabs key: add it in Settings › Voice.'
    expect(await afterDone(async () => '', upload({ error: key }).f)).toEqual({ error: key })
    expect(await afterDone(null, () => Promise.reject(new Error('x')))).toEqual({ error: SAY.unreached })
  })
  test('4: the words come back clean, whichever way they came (SHEP-334)', async () => {
    const said = 'so um I think the the button is too small. No, wait, the box'
    expect(await afterDone(async () => said, upload({ text: 'x' }).f)).toEqual({ text: 'So I think the box.' })
    expect(await afterDone(null, upload({ text: 'uh send it to Anna, sorry, Bob' }).f)).toEqual({ text: 'Send it to Bob.' })
    // only fillers: nothing was heard, never an empty box
    expect(await afterDone(async () => 'um', upload({ text: 'uh' }).f)).toEqual({ error: SAY.silence })
  })
  test('5: live words and the upload can both answer, but only one writes', async () => {
    const u = upload({ text: 'From the upload.' })
    expect(await afterDone(async () => 'From the live words.', u.f)).toEqual({ text: 'From the live words.' })
    expect(u.calls.length).toBe(0)
  })
  test('cancelled meanwhile: nothing comes back and nothing is uploaded', async () => {
    let over = false
    const u = upload({ text: 'x' })
    expect(await afterDone(async () => { over = true; return '' }, u.f, () => over)).toBe(null)
    expect(u.calls.length).toBe(0)
  })
  test('a live session that never answers is bounded, then uploads', async () => {
    const make = () => { const s: any = { readyState: 1, send() {}, close() {} }; setTimeout(() => s.onopen?.(), 0); return s as WebSocket }
    const live = liveSession(Promise.resolve('tok'), make)
    await Bun.sleep(5)
    expect(await afterDone(() => live.finish(30), upload({ text: 'late' }).f)).toEqual({ text: 'Late.' })
  })
  test('a WebSocket that throws ends the live session at once, so the recording is uploaded', async () => {
    const live = liveSession(Promise.resolve('tok'), () => { throw new Error('SecurityError') })
    await Bun.sleep(0)
    expect(live.broken).toBe(true)
    expect(await live.finish(1000)).toBe(null)
  })
})

describe("the mic's failures, in plain words", () => {
  test('each way the microphone fails says what went wrong', () => {
    expect(micError({ name: 'NotAllowedError' })).toBe(SAY.blocked)
    expect(micError({ name: 'SecurityError' })).toBe(SAY.blocked)
    expect(micError({ name: 'NotFoundError' })).toBe(SAY.noMic)
    expect(micError({ name: 'NotReadableError' })).toBe(SAY.busy)
    expect(micError(null)).toBe(SAY.noStart)
  })
  test('the words are plain: no codes or names, each a full sentence', () => {
    for (const w of [SAY.blocked, SAY.blockedApp, SAY.noMic, SAY.busy, SAY.noStart, SAY.asking, SAY.notYet, SAY.empty, SAY.unreached, SAY.slow, SAY.silence]) {
      expect(w).toMatch(/^[A-Z].*\.$/)
      expect(w).not.toMatch(/Error|AudioContext|worklet|WebSocket|token|undefined/)
    }
    expect(SAY.empty).toContain('empty')
    expect(SAY.silence).toContain('Nothing was heard')
  })
})

// SHEP-334: "it first always shows Allow mic for some reason. I believe I have allowed it." And again in 3.2.14: "it
// says, 'Allow in your browser,' ... before it starts every single time, even though I've already allowed it."
describe('1: "Allow the microphone" only while a prompt is really waiting', () => {
  const watch = (perm: PermissionState | null, answeredAfter: number | null, wait = 40, lies = false) => {
    let asked = -1
    const t0 = Date.now()
    const answered = () => answeredAfter !== null && Date.now() - t0 >= answeredAfter
    askWhen(Promise.resolve(perm), answered, () => { asked = Date.now() - t0 }, wait, () => lies)
    return () => asked
  }
  test('allowed: never, however slow the microphone is', async () => {
    const asked = watch('granted', null)
    await Bun.sleep(80)
    expect(asked()).toBe(-1)
  })
  test('blocked: no hint (the microphone refuses at once and the error says how to allow it)', async () => {
    const asked = watch('denied', null)
    await Bun.sleep(80)
    expect(asked()).toBe(-1)
  })
  test('"prompt" from a browser that then hands the microphone over at once (the Android app): never flashes', async () => {
    const asked = watch('prompt', 10)
    await Bun.sleep(80)
    expect(asked()).toBe(-1)
  })
  test('"prompt" with a prompt really waiting for the person: shown once the microphone still hasn’t answered', async () => {
    const asked = watch('prompt', null)
    await Bun.sleep(80)
    expect(asked()).toBeGreaterThanOrEqual(40)
  })
  test('"prompt" on a device where it proved untrue before: never', async () => {
    const asked = watch('prompt', null, 40, true)
    await Bun.sleep(80)
    expect(asked()).toBe(-1)
  })
  test('a browser that can’t say: only when the microphone hasn’t answered after a moment', async () => {
    const fast = watch(null, 10)
    await Bun.sleep(80)
    expect(fast()).toBe(-1)
    const slow = watch(null, null)
    await Bun.sleep(80)
    expect(slow()).toBeGreaterThanOrEqual(40)
  })
  test('stopped (the microphone answered, or cancelled): never', async () => {
    let asked = false
    const stop = askWhen(Promise.resolve(null), () => false, () => { asked = true }, 20)
    stop()
    await Bun.sleep(50)
    expect(asked).toBe(false)
  })
  test('blocked in the Android app: the words are about the app’s permission, not a browser', () => {
    expect(micError({ name: 'NotAllowedError' }, true)).toBe(SAY.blockedApp)
    expect(SAY.blockedApp).toContain('Shepherdr')
    expect(SAY.blockedApp).not.toContain('browser')
    expect(micError({ name: 'NotAllowedError' }, false)).toBe(SAY.blocked)
  })
})

// SHEP-334: "in the beginning, it loses some words". The live words' tap started after the recording (its audio module
// loaded and a phone's audio resumed only once the microphone was on), so speech from 0 ms reached the recording but not
// the live words, and Done took the live words.
describe('the opening words are never lost', () => {
  test('a clip that starts speaking at 0 ms: live words that missed its start are not taken; the recording is', async () => {
    // 5 s recorded from the first sample; the tap joined 0.8 s late and heard 4.2 s
    expect(wholeLive(4.2, 5.0)).toBe(false)
    const u = { calls: 0 }
    const said = wholeLive(4.2, 5.0) ? async () => 'we should send this to the repo.' : null
    const r = await afterDone(said, async () => { u.calls++; return { text: 'So I think we should send this to the repo.' } })
    expect(r).toEqual({ text: 'So I think we should send this to the repo.' })
    expect(u.calls).toBe(1)
  })
  test('live words that heard it all are taken (fast), within a tap’s small lag', () => {
    expect(wholeLive(5.0, 5.0)).toBe(true)
    expect(wholeLive(4.8, 5.0)).toBe(true)
    expect(wholeLive(0, 0.1)).toBe(false)
  })
  test('the microphone isn’t gated: no noise suppression or echo cancellation to clip the first syllables', () => {
    expect(MIC.noiseSuppression).toBe(false)
    expect(MIC.echoCancellation).toBe(false)
  })
})

// "it looks like the animation starts, but then it swallows the first few words". The wave showed as the phone handed
// over its microphone, while the samples were still exact zeros (its audio input starting): what was said then was
// lost. Now the wave (the signal to start talking) waits for the first real sound.
describe('the wave shows only once the microphone really hears', () => {
  test('a microphone still starting gives exact zeros; any real sound, however quiet, is not zero', () => {
    expect(sounds(new Float32Array(512))).toBe(false)
    const hum = new Float32Array(512)
    hum[300] = 0.00003
    expect(sounds(hum)).toBe(true)
  })

  /** a phone's microphone: zeros until `talk()`, then sound; MediaRecorder and the audio graph faked */
  function phone(perm: PermissionState = 'granted') {
    let live = false
    let last: any = null
    const g = globalThis as any
    const saved = { md: g.navigator?.mediaDevices, MR: g.MediaRecorder, AC: g.AudioContext, WS: g.WebSocket, perm: g.navigator?.permissions }
    const node = () => ({ connect: (n: any) => n ?? node(), gain: { value: 1 } })
    class AC {
      state = 'running'
      sampleRate = 48000
      destination = node()
      resume = async () => undefined
      close = async () => undefined
      createMediaStreamSource = () => node()
      createGain = () => node()
      createAnalyser = () => ({ ...node(), fftSize: 512, getFloatTimeDomainData: (b: Float32Array) => b.fill(live ? 0.01 : 0) })
    }
    class MR {
      state = 'inactive'
      mimeType = 'audio/webm'
      ondataavailable: any = null
      onstop: any = null
      start() { this.state = 'recording'; last = this }
      stop() { this.state = 'inactive'; this.onstop?.() }
    }
    const track: any = { stop: () => undefined }
    Object.defineProperty(g.navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [track] }) } })
    Object.defineProperty(g.navigator, 'permissions', { configurable: true, value: { query: async () => ({ state: perm }) } })
    g.MediaRecorder = MR
    g.AudioContext = AC
    g.WebSocket = undefined
    return {
      talk: () => { live = true },
      track,
      rec: () => last,
      restore: () => {
        Object.defineProperty(g.navigator, 'mediaDevices', { configurable: true, value: saved.md })
        Object.defineProperty(g.navigator, 'permissions', { configurable: true, value: saved.perm })
        g.MediaRecorder = saved.MR
        g.AudioContext = saved.AC
        g.WebSocket = saved.WS
      },
    }
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

  test('the phone took the microphone away (locked): what was heard is written down, and said (#1644)', async () => {
    const p = phone()
    const phases: Phase[] = []
    const said: (string | null)[] = []
    const was = globalThis.fetch
    const sizes: number[] = []
    globalThis.fetch = (async (_u: string, o: any) => { sizes.push(o.body.size); return new Response(JSON.stringify({ text: 'the first half' })) }) as any
    try {
      p.talk()
      dictate((t) => said.push(t), () => undefined, undefined, (x) => phases.push(x))
      await wait(120)
      const rec = p.rec()
      rec.ondataavailable({ data: new Blob(['sound']) })
      // the browser ends the recording itself once its microphone is gone
      rec.state = 'inactive'
      p.track.onended()
      await wait(400)
      expect(phases).toContain('cut')
      expect(sizes).toEqual([5])
      expect(said).toEqual(['The first half.'])
    } finally {
      globalThis.fetch = was
      p.restore()
    }
  })

  test('the microphone handed over but still silent: no wave; the first real sound shows it', async () => {
    const p = phone()
    const phases: Phase[] = []
    try {
      const d = dictate(() => undefined, () => undefined, undefined, (x) => phases.push(x))
      await wait(150)
      expect(phases).not.toContain('on')
      p.talk()
      await wait(80)
      expect(phases).toContain('on')
      d.cancel()
    } finally {
      p.restore()
    }
  })

  // 3.2.14: "it says, 'Allow in your browser,' ... before it starts every single time". The installed Android app's
  // browser answered 'prompt' though allowed, so the hint showed at once and stayed up until the first real sound.
  test('the Android app: "prompt" but the microphone comes at once: getting ready stays wordless, no hint ever', async () => {
    const p = phone('prompt')
    const phases: Phase[] = []
    try {
      const d = dictate(() => undefined, () => undefined, undefined, (x) => phases.push(x))
      await wait(ASK_WAIT + 300)
      expect(phases).toEqual(['given'])
      p.talk()
      await wait(80)
      expect(phases).toEqual(['given', 'on'])
      d.cancel()
    } finally {
      p.restore()
    }
  })

  test('Done before it really hears writes nothing and says the microphone hadn’t started', async () => {
    const p = phone()
    const why: string[] = []
    try {
      const d = dictate(() => undefined, (w) => why.push(w))
      await wait(80)
      d.finish()
      expect(why).toEqual([SAY.empty])
    } finally {
      p.restore()
    }
  })

  test('a muted microphone (only zeros) still shows the wave after a while, never a getting-ready forever', () => {
    expect(SOUND_WAIT).toBeGreaterThan(1000)
    expect(SOUND_WAIT).toBeLessThanOrEqual(5000)
  })
})
