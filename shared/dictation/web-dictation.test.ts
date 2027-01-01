import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { classifyMicrophoneError, classifyTranscribeError, createWebDictationController, encodeMonoWav16k,
  insertTextAtTextareaSelection, pcmLevel, resampleToInt16Mono, type WebDictationState } from './web-dictation.ts';

function fakeAudio(t: TestContext, sampleRate: number) {
  let onProcess: ((event: AudioProcessingEvent) => void) | null = null;
  const calls = { trackStop: 0 };
  const node = () => ({ connect() {}, disconnect() {} });
  class FakeAudioContext {
    sampleRate = sampleRate;
    state = 'running';
    destination = {};
    async resume() {}
    async close() {}
    createMediaStreamSource() { return node(); }
    createGain() { return { ...node(), gain: { value: 1 } }; }
    createScriptProcessor() {
      return { ...node(),
        set onaudioprocess(next: typeof onProcess) { onProcess = next; },
        get onaudioprocess() { return onProcess; } };
    }
  }
  const mediaDevices = { getUserMedia: async () => ({ getTracks: () => [{ stop() { calls.trackStop++; } }] }) };
  for (const [name, value] of Object.entries({ navigator: { mediaDevices }, AudioContext: FakeAudioContext })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => before ? Object.defineProperty(globalThis, name, before) : Reflect.deleteProperty(globalThis, name));
  }
  const speak = (seconds: number) => {
    const samples = Float32Array.from({ length: Math.round(sampleRate * seconds) }, (_, i) => 0.25 * Math.sin(i * 0.1));
    onProcess?.({ inputBuffer: { getChannelData: () => samples } } as unknown as AudioProcessingEvent);
  };
  return { calls, speak };
}

test('audio becomes 16 kHz mono PCM in a valid WAV file', () => {
  const pcm = resampleToInt16Mono(new Float32Array(4800).fill(0.5), 48_000, 16_000);
  assert.equal(pcm.length, 1600);
  assert.ok(pcmLevel(pcm) > 0.9);
  const wav = encodeMonoWav16k(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  assert.equal(wav.byteLength, 44 + 3200);
  assert.equal(String.fromCharCode(...wav.slice(0, 4)) + String.fromCharCode(...wav.slice(8, 12)), 'RIFFWAVE');
  assert.deepEqual([view.getUint16(22, true), view.getUint32(24, true), view.getUint32(40, true)], [1, 16_000, 3200]);
});

test('text replaces the selection and failures keep their reason', () => {
  const field = { selectionStart: 3, selectionEnd: 5 } as HTMLTextAreaElement;
  assert.deepEqual(insertTextAtTextareaSelection(field, 'fooXXbar', '你好'), { value: 'foo你好bar', caret: 5 });
  assert.deepEqual(insertTextAtTextareaSelection(null, 'hello', 'world'), { value: 'hello world', caret: 11 });
  assert.equal(classifyMicrophoneError(Object.assign(new Error(), { name: 'NotAllowedError' })), 'microphoneDenied');
  assert.equal(classifyMicrophoneError(Object.assign(new Error(), { name: 'NotFoundError' })), 'microphoneUnavailable');
  assert.equal(classifyTranscribeError(401, {}), 'signedOut');
  assert.equal(classifyTranscribeError(429, { error: 'stt_usage_limit_reached' }), 'quotaUsedUp');
  assert.equal(classifyTranscribeError(429, { error: 'dictation_daily_limit' }), 'quotaDailyLimit');
  assert.equal(classifyTranscribeError(500, {}), 'recognition');
});

test('a recording goes only to the service the caller named', async t => {
  const audio = fakeAudio(t, 48_000);
  const states: WebDictationState[] = [], transcripts: string[] = [], urls: string[] = [];
  const raw = 'synthetic words that are longer than twenty characters';
  const controller = createWebDictationController({
    apiBase: 'https://speech.example.test/',
    getAccessToken: async () => 'synthetic',
    onStateChange: state => states.push(state),
    onTranscript: text => transcripts.push(text),
    fetchImpl: (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return Response.json(String(input).includes('/polish') ? { text: raw + '.', changed: true } : { text: raw });
    }) as typeof fetch,
  });
  await controller.toggle();
  assert.equal(states.at(-1)?.phase, 'recording');
  audio.speak(1);
  await controller.toggle();
  assert.equal(audio.calls.trackStop, 1);
  assert.deepEqual(transcripts, [raw + '.']);
  assert.deepEqual(states.at(-1), { phase: 'idle', level: 0, failure: null });
  assert.deepEqual(urls, ['stt/transcribe?origin=app', 'dictation/polish', 'voice-clips']
    .map(path => 'https://speech.example.test/api/v1/' + path));
  controller.dispose();
});

test('a short tap sends nothing and an empty transcript is reported as no speech', async t => {
  const audio = fakeAudio(t, 16_000);
  const states: WebDictationState[] = [];
  let requests = 0;
  const controller = createWebDictationController({
    apiBase: 'https://speech.example.test',
    getAccessToken: async () => 'synthetic',
    onStateChange: state => states.push(state),
    onTranscript: () => assert.fail('no text expected'),
    fetchImpl: (async () => { requests++; return Response.json({ text: '   ' }); }) as typeof fetch,
  });
  await controller.start();
  audio.speak(0.2);
  await controller.stop();
  assert.equal(requests, 0);
  assert.equal(states.at(-1)?.phase, 'idle');
  await controller.start();
  audio.speak(1);
  await controller.stop();
  assert.equal(requests, 1);
  assert.equal(states.at(-1)?.failure, 'noSpeech');
  controller.dispose();
});
