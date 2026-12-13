import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { clientAbortSignal } from './shared.ts';

function fakeRequestReply(socketDestroyed: boolean) {
  const socket = new EventEmitter() as EventEmitter & { destroyed: boolean };
  socket.destroyed = socketDestroyed;
  const request = { raw: { aborted: false, socket } };
  const reply = { raw: new EventEmitter() };
  return { request, reply };
}

describe('clientAbortSignal', () => {
  it('is already aborted when the socket is destroyed before registration', () => {
    // The peer can disconnect during a preceding await (e.g. a 90s org
    // listing): the socket 'close' event has already fired, so a listener
    // registered afterwards would never run and the signal must instead
    // start out aborted.
    const { request, reply } = fakeRequestReply(true);
    const signal = clientAbortSignal(request as never, reply as never);
    expect(signal.aborted).toBe(true);
  });

  it('aborts when the socket closes after registration', () => {
    const { request, reply } = fakeRequestReply(false);
    const signal = clientAbortSignal(request as never, reply as never);
    expect(signal.aborted).toBe(false);
    (request.raw.socket as EventEmitter).emit('close');
    expect(signal.aborted).toBe(true);
  });
});
