import { describe, expect, it, vi } from 'vitest';
import {
  createBridgeLogger,
  createFailureReporter,
  formatBridgeLine,
  formatDuration,
  resolveBridgeColor,
  resolveBridgeLogLevel,
  type BridgeLogger,
  type FailureReport,
} from './bridge-logging.ts';

function mockLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } satisfies BridgeLogger;
}

describe('bridge logging', () => {
  it('formats one line per event with severity, source, and context', () => {
    expect(formatBridgeLine(
      'warn',
      'bridge',
      'relay failed\nagain',
      { request: 'task-1', retryIn: '2s', skipped: undefined },
      new Date('2026-11-27T15:04:05.123Z'),
    )).toBe('2026-11-27T15:04:05.123Z WARN  bridge    relay failed again request=task-1 retryIn=2s');
  });

  it('paints only the metadata when color is on, leaving the message and values plain', () => {
    const esc = '\u001b';
    const at = new Date('2026-11-27T15:04:05.123Z');
    expect(formatBridgeLine('warn', 'bridge', 'relay failed again', { request: 'task-1', retryIn: '2s' }, at, { color: true }))
      .toBe(`${esc}[2m2026-11-27T15:04:05.123Z${esc}[0m ${esc}[1;33mWARN ${esc}[0m ${esc}[36mbridge   ${esc}[0m relay failed again ${esc}[2mrequest${esc}[0m=task-1 ${esc}[2mretryIn${esc}[0m=2s`);
    expect(formatBridgeLine('debug', 'bridge', 'poll', {}, at, { color: true }))
      .toBe(`${esc}[2m2026-11-27T15:04:05.123Z${esc}[0m ${esc}[2mDEBUG${esc}[0m ${esc}[36mbridge   ${esc}[0m ${esc}[2mpoll${esc}[0m`);
    expect(formatBridgeLine('error', 'bridge', 'stopping', {}, at, { color: true }))
      .toContain(`${esc}[1;31mERROR${esc}[0m`);
    // INFO is deliberately not bold: only WARN/ERROR shout, so a normal line recedes.
    expect(formatBridgeLine('info', 'bridge', 'ready', {}, at, { color: true }))
      .toContain(`${esc}[32mINFO ${esc}[0m`);
  });

  it('strips control characters from quoted output so a message cannot inject color', () => {
    const at = new Date('2026-11-27T15:04:05.123Z');
    const plain = formatBridgeLine('info', 'bridge', 'saw \u001b[31mred', { note: 'a\u0007b', 'bad\u001bkey': 'v' }, at);
    expect(plain).not.toContain('\u001b');
    expect(plain).toContain('saw [31mred');
    expect(plain).toContain('bad key=v');
    const colored = formatBridgeLine('info', 'bridge', 'saw \u001b[31mred', { note: 'x' }, at, { color: true });
    // timestamp + level + source + one key: four painted segments, two escapes each.
    expect(colored.match(/\u001b/g)).toHaveLength(8);
  });

  it('resolves color from flags, environment, and the terminal like Node does', () => {
    const tty = { isTTY: true };
    const pipe = { isTTY: false };
    expect(resolveBridgeColor([], {}, tty)).toBe(true);
    expect(resolveBridgeColor([], {}, pipe)).toBe(false);
    expect(resolveBridgeColor([], {})).toBe(false);

    expect(resolveBridgeColor([], { NO_COLOR: '1' }, tty)).toBe(false);
    expect(resolveBridgeColor([], { NO_COLOR: '' }, tty)).toBe(true);
    expect(resolveBridgeColor([], { NODE_DISABLE_COLORS: '1' }, tty)).toBe(false);
    expect(resolveBridgeColor([], { TERM: 'dumb' }, tty)).toBe(false);

    expect(resolveBridgeColor([], { FORCE_COLOR: '1' }, pipe)).toBe(true);
    expect(resolveBridgeColor([], { FORCE_COLOR: '2' }, pipe)).toBe(true);
    expect(resolveBridgeColor([], { FORCE_COLOR: '' }, pipe)).toBe(true);
    expect(resolveBridgeColor([], { FORCE_COLOR: '0' }, tty)).toBe(false);
    expect(resolveBridgeColor([], { FORCE_COLOR: 'false' }, tty)).toBe(false);
    // Node lets FORCE_COLOR win over NO_COLOR.
    expect(resolveBridgeColor([], { FORCE_COLOR: '1', NO_COLOR: '1' }, pipe)).toBe(true);

    expect(resolveBridgeColor(['--no-color'], {}, tty)).toBe(false);
    expect(resolveBridgeColor(['--color=never'], {}, tty)).toBe(false);
    expect(resolveBridgeColor(['--color'], {}, pipe)).toBe(true);
    expect(resolveBridgeColor(['--color=always'], {}, pipe)).toBe(true);
    expect(resolveBridgeColor(['--color', '--no-color'], {}, tty)).toBe(false);
    // An explicit flag wins over the environment for this run.
    expect(resolveBridgeColor(['--color'], { NO_COLOR: '1' }, pipe)).toBe(true);
    expect(resolveBridgeColor(['--no-color'], { FORCE_COLOR: '1' }, tty)).toBe(false);
  });

  it('formats durations in the unit a reader can act on', () => {
    expect(formatDuration(0)).toBe('0ms');
    expect(formatDuration(999)).toBe('999ms');
    expect(formatDuration(1_000)).toBe('1s');
    expect(formatDuration(1_234)).toBe('1.23s');
    expect(formatDuration(2_000)).toBe('2s');
    expect(formatDuration(12_345)).toBe('12.3s');
    expect(formatDuration(65_000)).toBe('65s');
  });

  it('shows warnings at every level and reserves debug for verbose output', () => {
    const at = new Date('2026-11-27T15:04:05.123Z');
    const sink = vi.fn();
    const logger = createBridgeLogger(sink, 'debug', 'test', () => at);
    logger.debug('poll');
    logger.info('ready');
    logger.warn('retrying');
    logger.error('stopping');

    expect(sink.mock.calls.map(([line]) => line)).toEqual([
      '2026-11-27T15:04:05.123Z DEBUG test      poll',
      '2026-11-27T15:04:05.123Z INFO  test      ready',
      '2026-11-27T15:04:05.123Z WARN  test      retrying',
      '2026-11-27T15:04:05.123Z ERROR test      stopping',
    ]);

    const defaultSink = vi.fn();
    const defaultLogger = createBridgeLogger(defaultSink, 'info', 'test', () => at);
    defaultLogger.debug('poll');
    defaultLogger.info('ready');
    expect(defaultSink).toHaveBeenCalledTimes(1);

    const quietSink = vi.fn();
    const quietLogger = createBridgeLogger(quietSink, 'quiet', 'test', () => at);
    quietLogger.debug('poll');
    quietLogger.info('ready');
    quietLogger.warn('retrying');
    quietLogger.error('stopping');
    expect(quietSink).toHaveBeenCalledTimes(2);
    expect(quietSink.mock.calls.map(([line]) => line)).toEqual([
      '2026-11-27T15:04:05.123Z WARN  test      retrying',
      '2026-11-27T15:04:05.123Z ERROR test      stopping',
    ]);
  });

  it('passes the color option through the logger and defaults to plain', () => {
    const at = new Date('2026-11-27T15:04:05.123Z');
    const sink = vi.fn();
    const logger = createBridgeLogger(sink, 'info', 'test', () => at, { color: true });
    logger.info('ready', { version: '1.2.3' });
    expect(sink.mock.calls[0][0]).toContain('\u001b[32mINFO \u001b[0m');
    expect(sink.mock.calls[0][0]).toContain('\u001b[2mversion\u001b[0m=1.2.3');

    const plainSink = vi.fn();
    createBridgeLogger(plainSink, 'info', 'test', () => at).info('ready');
    expect(plainSink.mock.calls[0][0]).not.toContain('\u001b');
  });

  it('resolves the level from CLI flags and the environment', () => {
    expect(resolveBridgeLogLevel(['start'], {})).toBe('info');
    expect(resolveBridgeLogLevel(['start', '--verbose'], {})).toBe('debug');
    expect(resolveBridgeLogLevel(['start'], { DCAT_BRIDGE_LOG_LEVEL: 'debug' })).toBe('debug');
    expect(resolveBridgeLogLevel(['start'], { DCAT_BRIDGE_LOG_LEVEL: 'quiet' })).toBe('quiet');
    expect(resolveBridgeLogLevel(['start', '--quiet', '--verbose'], {})).toBe('quiet');
  });

  it('summarizes repeated failures without reusing the first failure duration', () => {
    const logger = mockLogger();
    let clock = 0;
    const reporter = createFailureReporter(logger, () => clock);
    const failure: FailureReport = {
      key: 'cli.status:Network down',
      message: 'cli.status failed: Network down',
      fields: { request: 'task-1', duration: '12ms' },
    };

    reporter.report(failure);
    expect(logger.warn).toHaveBeenCalledWith(failure.message, failure.fields);

    clock = 60_000;
    reporter.report({ ...failure, fields: { request: 'task-2', duration: '34ms' } });
    clock = 4 * 60_000;
    reporter.report({ ...failure, fields: { request: 'task-3', duration: '56ms' } });
    expect(logger.warn).toHaveBeenCalledTimes(1);

    clock = 5 * 60_000;
    reporter.report({ ...failure, fields: { request: 'task-4', duration: '78ms' } });
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenLastCalledWith(failure.message, { repeated: 3 });

    reporter.success();
    expect(logger.info).toHaveBeenCalledWith('normal operation resumed after 4 failures');
  });

  it('starts a fresh failure episode after a quiet period', () => {
    const logger = mockLogger();
    let clock = 0;
    const reporter = createFailureReporter(logger, () => clock);
    const failure: FailureReport = {
      key: 'relay',
      message: 'relay request failed: Network down',
      fields: { retryIn: '2s' },
    };

    reporter.report(failure);
    clock = 60_000;
    reporter.report(failure);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    clock = 10 * 60_000;
    reporter.report(failure);
    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenNthCalledWith(2, failure.message, { repeated: 1 });
    expect(logger.warn).toHaveBeenNthCalledWith(3, failure.message, failure.fields);
  });

  it('reports suppressed failures when the failure mode changes', () => {
    const logger = mockLogger();
    const reporter = createFailureReporter(logger, () => 0);
    const first: FailureReport = { key: 'relay', message: 'relay request failed: Network down' };
    const second: FailureReport = { key: 'cli.status', message: 'cli.status failed: Forbidden' };

    reporter.report(first);
    reporter.report(first);
    reporter.report(second);

    expect(logger.warn.mock.calls.map(([message, fields]) => [message, fields])).toEqual([
      [first.message, undefined],
      [first.message, { repeated: 1 }],
      [second.message, undefined],
    ]);
    reporter.success();
    expect(logger.info).toHaveBeenCalledWith('normal operation resumed after 3 failures');
  });

  it('bounds flapping failures and announces recovery once', () => {
    const logger = mockLogger();
    const reporter = createFailureReporter(logger, () => 0);
    const failure: FailureReport = { key: 'relay', message: 'relay request failed: Network down' };

    reporter.report(failure);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      reporter.success();
      reporter.report(failure);
    }

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith('normal operation resumed after 1 failure');
  });
});
