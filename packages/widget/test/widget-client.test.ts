import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import { WidgetClient } from '../src/client/WidgetClient.ts';

class FakeSocket {
  static OPEN = 1;
  static latest: FakeSocket;
  readyState = 0;
  sent: string[] = [];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() {
    FakeSocket.latest = this;
    queueMicrotask(() => {
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
    });
  }
  send(data: string) { this.sent.push(JSON.parse(data).message); }
  close() { this.readyState = 3; this.onclose?.(); }
  receive(type: string, payload: object = {}) {
    this.onmessage?.({ data: JSON.stringify({ channel: 'client', type, payload }) });
  }
}

const real = { WebSocket: globalThis.WebSocket, sessionStorage: globalThis.sessionStorage };
const agent = { status: 'active', wsUrl: 'ws://agent', config: { reconnectDelay: 1 } };
let client: WidgetClient;
let state: { processing: boolean; streaming: boolean; queued: number };

beforeEach(async () => {
  const stored = new Map<string, string>();
  Object.assign(globalThis, {
    WebSocket: FakeSocket,
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    },
  });
  spyOn(globalThis, 'fetch').mockImplementation((async () => Response.json(agent)) as never);
  client = new WidgetClient('http://agent', 'a');
  state = { processing: false, streaming: false, queued: 0 };
  client.onProcessingChange((value) => { state.processing = value; });
  client.onStreamingChange((value) => { state.streaming = value; });
  client.onQueueChange((value) => { state.queued = value; });
  await client.initWidget();
});
afterEach(() => {
  client.dispose();
  Object.assign(globalThis, real);
  spyOn(globalThis, 'fetch').mockRestore();
});

it('reports waiting, then streaming, then idle over one turn', async () => {
  await client.sendMessage('hi');
  expect(state).toEqual({ processing: true, streaming: false, queued: 0 });
  FakeSocket.latest.receive('text-start', { id: 't' });
  FakeSocket.latest.receive('text-delta', { id: 't', delta: 'Hello' });
  expect(state).toEqual({ processing: false, streaming: true, queued: 0 });
  FakeSocket.latest.receive('text-end', { id: 't' });
  FakeSocket.latest.receive('done');
  expect(state).toEqual({ processing: false, streaming: false, queued: 0 });
  expect(client.getMessages().map((m) => [m.role, m.content, !!m.isStreaming])).toEqual([
    ['user', 'hi', false], ['assistant', 'Hello', false],
  ]);
});

it('holds messages sent during a turn and delivers them when it ends', async () => {
  const socket = FakeSocket.latest;
  await client.sendMessage('one');
  await client.sendMessage('two');
  socket.receive('text-delta', { id: 't', delta: '...' });
  await client.sendMessage('three');
  expect(socket.sent).toEqual(['one']);
  expect(state.queued).toBe(2);
  socket.receive('done');
  expect(socket.sent).toEqual(['one', 'two\n\nthree']);
  expect(state).toEqual({ processing: true, streaming: false, queued: 0 });
});

it('keeps a reply in one piece when the user writes during it', async () => {
  const socket = FakeSocket.latest;
  await client.sendMessage('one');
  socket.receive('text-start', { id: 't' });
  socket.receive('text-delta', { id: 't', delta: 'Hel' });
  await client.sendMessage('two');
  socket.receive('text-delta', { id: 't', delta: 'lo' });
  socket.receive('text-end', { id: 't' });
  expect(client.getMessages().map((m) => [m.role, m.content, !!m.isStreaming])).toEqual([
    ['user', 'one', false], ['assistant', 'Hello', false], ['user', 'two', false],
  ]);
});

it('delivers held messages after a turn that failed', async () => {
  const socket = FakeSocket.latest;
  await client.sendMessage('one');
  await client.sendMessage('two');
  socket.receive('error', { error: 'boom' });
  expect(socket.sent).toEqual(['one']);
  socket.receive('done');
  expect(socket.sent).toEqual(['one', 'two']);
});

it('delivers held messages after the connection drops and returns', async () => {
  const first = FakeSocket.latest;
  await client.sendMessage('one');
  await client.sendMessage('two');
  first.close();
  expect(state.processing).toBe(false);
  await Bun.sleep(20);
  expect(FakeSocket.latest).not.toBe(first);
  expect(FakeSocket.latest.sent).toEqual(['two']);
});
