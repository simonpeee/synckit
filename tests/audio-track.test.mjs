import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { extractAudio } from '../src/audio-track.mjs'
import { audioStart, mp4Reader } from '../src/timing.mjs'
import { decodeAudio, decodeTones } from '../src/analyze.mjs'

const reference = readFileSync(new URL('../assets/sync-test.mp4', import.meta.url))

test('repackages all AAC samples as one audio-only track without re-encoding', () => {
  const track = extractAudio(Uint8Array.from(reference).buffer)
  assert.equal(track.sampleRate, 48000)
  assert.equal(track.samples.length, reference.readUInt32BE(reference.lastIndexOf('stsz') + 12))
  assert.equal(track.trimMs, 0)
  const m4a = Buffer.from(track.bytes)
  assert.equal(m4a.toString('ascii', 8, 12), 'M4A ')
  assert.equal(m4a.includes('vide'), false)
  assert.ok(m4a.includes('soun'))
  const recovered = extractAudio(track.bytes)
  assert.deepEqual(Buffer.concat(recovered.samples), Buffer.concat(track.samples))
})

test('retries with M4A even if a failed decode detached the video buffer', async t => {
  let calls = 0
  globalThis.OfflineAudioContext = class {
    async decodeAudioData(bytes) {
      calls++
      if (calls === 1) {
        structuredClone(bytes, { transfer: [bytes] })
        throw new DOMException('Unsupported video', 'EncodingError')
      }
      assert.equal(Buffer.from(bytes).toString('ascii', 8, 12), 'M4A ')
      const samples = new Float32Array(48000)
      for (let i = 4800; i < 12000; i++) samples[i] = Math.sin(i * Math.PI / 24)
      return { sampleRate: 48000, getChannelData: () => samples }
    }
  }
  t.after(() => { delete globalThis.OfflineAudioContext })
  assert.deepEqual(await decodeTones(new Blob([reference])), [100])
  assert.equal(calls, 2)
})

for (const removed of [0, 2112]) {
  test('AAC priming is applied once when the audio-only decoder removes ' + removed + ' samples', async t => {
    const bytes = Uint8Array.from(reference).buffer
    const view = new DataView(bytes)
    const { track, box } = mp4Reader(view)
    const edit = box(box(track, 'edts'), 'elst')
    view.setUint32(edit.start + 8, 9960)
    view.setInt32(edit.start + 12, 2112)
    const pcm = new Float32Array(extractAudio(bytes).samples.length * 1024)
    pcm[2112 + 4800] = 1
    globalThis.OfflineAudioContext = class {
      async decodeAudioData(data) {
        const isAudio = Buffer.from(data).toString('ascii', 8, 12) === 'M4A '
        return { sampleRate: 48000, getChannelData: () => pcm.subarray(isAudio ? removed : 4224) }
      }
    }
    t.after(() => { delete globalThis.OfflineAudioContext })
    const result = await decodeAudio(new Blob([bytes]))
    assert.equal(result.samples.indexOf(1), 4800)
    assert.equal(result.samples.length, 9960 * 48)
  })
}

test('complete AAC packet output bypasses native movie decoding and retains the correct onset', async t => {
  const bytes = Uint8Array.from(reference).buffer
  const view = new DataView(bytes)
  const { track, box } = mp4Reader(view)
  const edit = box(box(track, 'edts'), 'elst')
  view.setUint32(edit.start + 8, 9960)
  view.setInt32(edit.start + 12, 2112)
  globalThis.OfflineAudioContext = class {}
  globalThis.EncodedAudioChunk = class {}
  globalThis.AudioDecoder = class {
    constructor({ output }) { this.output = output }
    configure() { this.index = 0 }
    decode() {
      const start = this.index++ * 1024
      this.output({
        numberOfFrames: 1024,
        copyTo(dest) {
          const index = 2112 + 4800 - start
          if (index >= 0 && index < dest.length) dest[index] = 1
        },
        close() {}
      })
    }
    flush() {}
    close() {}
  }
  t.after(() => {
    delete globalThis.OfflineAudioContext
    delete globalThis.EncodedAudioChunk
    delete globalThis.AudioDecoder
  })
  const result = await decodeAudio(new Blob([bytes]))
  assert.equal(result.decoder, 'AAC packets')
  assert.equal(result.samples.indexOf(1), 4800)
  assert.equal(result.samples.length, 9960 * 48)
})

test('reports a missing sound track separately from a decoding failure', async () => {
  const silent = Uint8Array.from(reference)
  silent.set(Buffer.from('vide'), reference.indexOf('soun'))
  assert.equal(audioStart(silent.buffer).missing, true)
  await assert.rejects(decodeTones(new Blob([silent])), /no audio track/)
})

for (const fallback of ['M4A', 'WebCodecs']) {
  test(fallback + ' fallback detects only tones inside the audio edit at half speed', async t => {
    const bytes = Uint8Array.from(reference).buffer
    const view = new DataView(bytes)
    const { track, box } = mp4Reader(view)
    const edit = box(box(track, 'edts'), 'elst')
    // Keep 3.95 seconds starting half a second into the AAC stream.
    view.setUint32(edit.start + 8, 3950)
    view.setInt32(edit.start + 12, 24000)
    const rate = fallback === 'M4A' ? 24000 : 48000
    const pcm = new Float32Array(rate * 5)
    for (const ms of [-300, 1000, 3750, 4000]) {
      const first = (ms + 500) * rate / 1000
      for (let i = first; i < first + rate / 10; i++) pcm[i] = Math.sin(2 * Math.PI * 1000 * i / rate)
    }
    globalThis.OfflineAudioContext = class {
      async decodeAudioData(data) {
        if (fallback !== 'M4A' || data === bytes) throw Error('Unsupported container')
        return { sampleRate: rate, getChannelData: () => pcm }
      }
    }
    globalThis.EncodedAudioChunk = class {}
    globalThis.AudioDecoder = class {
      constructor({ output }) { this.output = output }
      configure() {}
      decode() {
        if (this.done) return
        this.done = true
        this.output({ numberOfFrames: pcm.length, copyTo: dest => dest.set(pcm), close() {} })
      }
      flush() {}
      close() {}
    }
    t.after(() => {
      delete globalThis.OfflineAudioContext
      delete globalThis.EncodedAudioChunk
      delete globalThis.AudioDecoder
    })
    const tones = await decodeTones(new Blob([bytes]), undefined, 1000, 50, -50, bytes, 2)
    assert.deepEqual(tones, [1000, 3750])
  })
}

test('reads recorder fragments with explicit sample sizes and a delayed first packet', () => {
  const original = Uint8Array.from(reference)
  const [first, second] = extractAudio(original.buffer).samples
  const uint = value => Buffer.from([value >>> 24, value >>> 16, value >>> 8, value])
  function box(name, ...parts) {
    const data = Buffer.concat(parts)
    return Buffer.concat([uint(8 + data.length), Buffer.from(name), data])
  }
  // Retain the reference metadata, replacing the interleaved data with one fragment.
  const start = reference.indexOf('moov') - 4
  const movie = Buffer.from(reference.subarray(start, start + reference.readUInt32BE(start)))
  movie.writeUInt32BE(0, movie.lastIndexOf('stsz') + 12)
  const header = box('tfhd', uint(0x20000), uint(2))
  const time = box('tfdt', uint(0), uint(5760))
  const fragment = offset => box('moof', box('traf', header, time,
    box('trun', uint(0x201), uint(2), uint(offset), uint(first.length), uint(second.length))))
  const data = Buffer.concat([movie, fragment(fragment(0).length + 8), box('mdat', first, second)])
  const file = Uint8Array.from(data).buffer
  assert.equal(audioStart(file).offsetMs, 120)
  const track = extractAudio(file)
  assert.deepEqual(track.samples, [first, second])
  assert.throws(() => extractAudio(file.slice(0, -1)), /Invalid AAC sample/)
})
