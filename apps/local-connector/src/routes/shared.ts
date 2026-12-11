import type { FastifyReply, FastifyRequest } from 'fastify';
import { CliError, safeErrorMessage } from '@dcat/salesforce-cli';

/**
 * Signal that fires when the browser disconnects mid-handler. Neither
 * Fastify's request.signal (keyed on the raw stream 'close', which fires as
 * soon as the body is consumed) nor the deprecated raw 'aborted' event
 * fires reliably while the handler is still running. The socket 'close'
 * event does — but only until the response is sent: after that, a socket
 * closing is a normal idle/browser event and must not kill background work
 * the caller will keep polling.
 */
export function clientAbortSignal(request: FastifyRequest, reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  if (request.raw.aborted) controller.abort();
  const socket = request.raw.socket;
  const onSocketClose = () => controller.abort();
  socket?.once('close', onSocketClose);
  const cleanup = () => socket?.removeListener('close', onSocketClose);
  reply.raw.once('finish', cleanup);
  reply.raw.once('close', cleanup);
  return controller.signal;
}

export function sendRouteError(reply: FastifyReply, error: unknown, fallbackCode = 'REQUEST_FAILED') {
  const code = error instanceof CliError ? error.code : fallbackCode;
  const status = code === 'INVALID_ARGUMENT' ? 400 : 502;
  return reply.code(status).send({ error: { code, message: safeErrorMessage(error) } });
}
