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

test('transcription goes only to the named service and does not opt into history', async t => {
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
  assert.deepEqual(urls, ['stt/transcribe?origin=app', 'dictation/polish']
    .map(path => 'https://speech.example.test/api/v1/' + path));
  controller.dispose();
});

for (const surface of ['windows_desktop', 'web_chat', 'mac_global'] as const) {
  test(`history requires permission throughout the recording and preserves ${surface}`, async t => {
    const audio = fakeAudio(t, 16_000);
    const history: FormData[] = [];
    const texts: string[] = [];
    let enabled = false;
    const controller = createWebDictationController({
      apiBase: 'https://speech.example.test',
      surface,
      allowVoiceHistory: () => enabled,
      getAccessToken: async () => 'synthetic',
      onStateChange: () => {},
      onTranscript: text => texts.push(text),
      fetchImpl: async (input, init) => {
        assert.equal(init?.redirect, 'error');
        if (String(input).endsWith('/voice-clips')) {
          assert.ok(init?.body instanceof FormData);
          history.push(init.body);
          throw new Error('History unavailable');
        }
        return Response.json({ text: 'hello' });
      },
    });
    for (const [atStart, atEnd] of [[false, true], [true, false], [true, true]]) {
      enabled = atStart;
      await controller.start();
      audio.speak(1);
      enabled = atEnd;
      await controller.stop();
    }
    assert.deepEqual(texts, ['hello', 'hello', 'hello']);
    assert.equal(history.length, 1);
    assert.equal(history[0].get('surface'), surface);
    assert.equal(history[0].get('transcript'), 'hello');
    assert.ok(history[0].get('file') instanceof Blob);
    controller.dispose();
  });
}

test('a missing or unsafe speech service fails before recording', () => {
  for (const apiBase of ['', '/', 'http://speech.example.test', 'https://user@speech.example.test', 'https://speech.example.test/?path']) {
    assert.throws(() => createWebDictationController({
      apiBase, getAccessToken: async () => null, onStateChange() {}, onTranscript() {},
    }), TypeError);
  }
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

test('cancelling during microphone permission releases the late stream and a second start does not reopen it', async t => {
  const audio = fakeAudio(t, 16_000);
  const open = navigator.mediaDevices.getUserMedia;
  let release!: () => void;
  const permission = new Promise<void>(resolve => { release = resolve; });
  let count = 0;
  navigator.mediaDevices.getUserMedia = async constraints => {
    count++;
    await permission;
    return open(constraints);
  };
  const controller = createWebDictationController({
    apiBase: 'https://speech.example.test', getAccessToken: async () => 'example',
    onStateChange() {}, onTranscript: () => assert.fail('cancelled'),
  });
  const first = controller.start();
  const second = controller.start();
  await new Promise(resolve => setImmediate(resolve));
  controller.cancel();
  release();
  await Promise.all([first, second]);
  assert.equal(controller.state().phase, 'idle');
  assert.equal(count, 1);
  assert.equal(audio.calls.trackStop, 1);
  controller.dispose();
});

test('a recording cannot be sent or inserted after signing into another account', async t => {
  const audio = fakeAudio(t, 16_000);
  let current = 'first', sends = 0, inserts = 0;
  const controller = createWebDictationController({
    apiBase: 'https://speech.example.test', getAccessToken: async () => current,
    onStateChange() {}, onTranscript() { inserts++; }, allowVoiceHistory: () => true,
    fetchImpl: async () => {
      sends++;
      current = 'second';
      return Response.json({ text: 'from first' });
    },
  });
  t.after(() => controller.dispose());
  await controller.start();
  audio.speak(1);
  current = 'second';
  await controller.stop();
  assert.equal(sends, 0);
  current = 'first';
  await controller.start();
  audio.speak(1);
  await controller.stop();
  assert.equal(sends, 1);
  assert.equal(inserts, 0);
});
