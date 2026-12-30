import { afterEach, describe, expect, it, vi } from 'vitest';
import { cliVersionOutput, orgListJson } from '@dcat/test-fixtures';
import { SalesforceCliAdapter, validateAlias, validateRestPath } from './adapter.ts';
import { CliError } from './errors.ts';
import { stripCliNotices } from './redact.ts';
import { getCliReadConcurrency, resetCliReadConcurrencyForTests } from './run.ts';
import type { ProcessRunner, RunOptions } from './run.ts';

function fakeRunner(overrides: Partial<ProcessRunner> = {}): ProcessRunner {
  return {
    run: vi.fn(async (args: readonly string[], _options?: RunOptions) => ({
      stdout: args[0] === '--version' ? cliVersionOutput : orgListJson,
      stderr: '',
      exitCode: 0,
    })),
    ...overrides,
  };
}

const cliNotices = [
  '»   Warning: @salesforce/cli update available from 2.116.6 to 2.158.7.',
  "Warning: This command is currently in beta. Any aspect of this command can change without advanced notice. Don't use beta commands in your scripts.",
].join('\n');

describe('SalesforceCliAdapter', () => {
  it('uses only fixed, allowlisted arguments', async () => {
    const runner = fakeRunner();
    const adapter = new SalesforceCliAdapter(runner);
    expect(await adapter.status()).toMatchObject({ installed: true, version: '2.116.6' });
    expect(await adapter.listOrgs()).toHaveLength(1);
    expect(runner.run).toHaveBeenNthCalledWith(1, ['--version'], { timeoutMs: 15_000 });
    expect(runner.run).toHaveBeenNthCalledWith(2, ['org', 'list', '--json'], { timeoutMs: 90_000 });
  });

  it('propagates cancellation from status instead of reporting not-installed', async () => {
    const runner = fakeRunner({
      run: vi.fn(async () => {
        throw new CliError('TIMEOUT', 'Salesforce CLI command was cancelled.');
      }),
    });
    const adapter = new SalesforceCliAdapter(runner);
    await expect(adapter.status()).rejects.toThrow(/cancelled/);
  });

  it('passes REST URLs positionally and never uses --url or --json', async () => {
    const runner = fakeRunner();
    const adapter = new SalesforceCliAdapter(runner);
    await adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-spaces');
    expect(runner.run).toHaveBeenCalledWith(
      [
        'api',
        'request',
        'rest',
        '/services/data/v65.0/ssot/data-spaces',
        '--method',
        'GET',
        '--target-org',
        'demo-uat',
      ],
      // First read for an alias is the exclusive warm-up (shared: false).
      { timeoutMs: 90_000, queue: true, shared: false },
    );
    const args = vi.mocked(runner.run).mock.calls[0]?.[0].join(' ') ?? '';
    expect(args).not.toContain('--url');
    expect(args).not.toContain('--json');
  });

  it('forwards the interactive priority to the runner without changing the arguments', async () => {
    const runner = fakeRunner();
    const adapter = new SalesforceCliAdapter(runner);
    await adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-spaces', { priority: 'interactive' });
    expect(runner.run).toHaveBeenCalledWith(
      ['api', 'request', 'rest', '/services/data/v65.0/ssot/data-spaces', '--method', 'GET', '--target-org', 'demo-uat'],
      { timeoutMs: 90_000, priority: 'interactive', queue: true, shared: false },
    );
  });

  it('rejects unsafe aliases and REST paths before spawning', async () => {
    const adapter = new SalesforceCliAdapter(fakeRunner());
    await expect(adapter.listOrgs()).resolves.toHaveLength(1);
    expect(() => validateAlias('alias; rm -rf /')).toThrow(CliError);
    expect(() => validateRestPath('https://evil.example/')).toThrow(CliError);
    expect(() => validateRestPath('services/data/v65.0/../sobjects')).toThrow(CliError);
    // Percent-encoded traversal in the path portion is rejected even though
    // the literal `..` check cannot see it.
    expect(() => validateRestPath('services/data/v65.0/%2e%2e/admin')).toThrow(CliError);
    expect(() => validateRestPath('services/data/v65.0/%2e%2e%2fadmin')).toThrow(CliError);
    expect(() => validateRestPath('services/data/v65.0/ssot%2f..%2fadmin')).toThrow(CliError);
    // Encoded slashes remain legal inside continuation tokens in the query.
    expect(() => validateRestPath('services/data/v65.0/ssot/data-lake-objects?nextToken=a%2Fb%2e%2e'))
      .not.toThrow();
  });

  it('accepts unescaped continuation-token characters from encodeURIComponent', async () => {
    const runner = fakeRunner();
    const adapter = new SalesforceCliAdapter(runner);
    const path = "services/data/v65.0/ssot/data-lake-objects?nextToken=abc!def'ghi*jkl(mno)";
    await expect(adapter.restGet('demo-uat', path)).resolves.toBeTruthy();
    expect(runner.run).toHaveBeenCalledWith(
      ['api', 'request', 'rest', `/${path}`, '--method', 'GET', '--target-org', 'demo-uat'],
      { timeoutMs: 90_000, queue: true, shared: false },
    );
  });

  it('resolves login as soon as a new authorization appears, without waiting for the CLI process', async () => {
    type RunResult = { stdout: string; stderr: string; exitCode: number };
    let finishLogin!: (result: RunResult) => void;
    const loginPending = new Promise<RunResult>((resolve) => {
      finishLogin = resolve;
    });
    let listCalls = 0;
    const changedOrgList = JSON.parse(orgListJson) as { result: { nonScratchOrgs: Array<{ username: string }> } };
    changedOrgList.result.nonScratchOrgs[0]!.username = 'new-user@example.invalid';

    const runner: ProcessRunner = {
      run: vi.fn(async (args: readonly string[]): Promise<RunResult> => {
        if (args[0] === 'org' && args[1] === 'list') {
          listCalls += 1;
          return { stdout: listCalls === 1 ? orgListJson : JSON.stringify(changedOrgList), stderr: '', exitCode: 0 };
        }
        if (args[0] === 'org' && args[1] === 'login') return loginPending;
        return { stdout: '', stderr: '', exitCode: 0 };
      }),
    };
    const adapter = new SalesforceCliAdapter(runner);

    await expect(adapter.loginOrg('demo-uat', undefined, 'chrome')).resolves.toEqual({
      alias: 'demo-uat',
      connected: true,
    });
    expect(runner.run).toHaveBeenCalledWith(
      ['org', 'list', '--skip-connection-status', '--json'],
      { timeoutMs: 15_000 },
    );
    const loginOptions = vi.mocked(runner.run).mock.calls.find(
      ([args]) => args[0] === 'org' && args[1] === 'login',
    )?.[1];
    expect(loginOptions).toMatchObject({ timeoutMs: 5 * 60_000, windowsHide: false });
    // The login writes auth/config state, so it must take the exclusive
    // queue like every other non-read; only the detection probe opts out.
    expect(loginOptions?.queue).not.toBe(false);
    expect(loginOptions?.signal?.aborted).toBe(true);

    // Resolve the pending fake CLI process; the real runner was told to kill it.
    finishLogin({ stdout: '', stderr: '', exitCode: 0 });
    await loginPending;
  });

  it('aborts a pending login when the caller signal fires', async () => {
    const runner: ProcessRunner = {
      run: vi.fn(async (args: readonly string[], options?: RunOptions) => {
        if (args[0] === 'org' && args[1] === 'list') return { stdout: orgListJson, stderr: '', exitCode: 0 };
        if (args[0] === 'org' && args[1] === 'login') {
          return await new Promise<{ stdout: string; stderr: string; exitCode: number }>((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => reject(new Error('login process killed')), { once: true });
          });
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      }),
    };
    const adapter = new SalesforceCliAdapter(runner);
    const controller = new AbortController();
    const login = adapter.loginOrg('demo-uat', undefined, undefined, { signal: controller.signal });
    login.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 30));
    controller.abort();

    await expect(login).rejects.toThrow();
  });

  it('propagates a failed login instead of waiting for the detection timeout', async () => {
    const runner: ProcessRunner = {
      run: vi.fn(async (args: readonly string[]) => {
        if (args[0] === 'org' && args[1] === 'list') return { stdout: orgListJson, stderr: '', exitCode: 0 };
        if (args[0] === 'org' && args[1] === 'login') {
          return { stdout: '', stderr: 'ERROR: login was cancelled', exitCode: 1 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      }),
    };
    const adapter = new SalesforceCliAdapter(runner);

    await expect(adapter.loginOrg('demo-uat')).rejects.toThrow(/login was cancelled/);
  });

  it('forwards the caller signal to the pre-login baseline listing', async () => {
    const seenOptions: Array<RunOptions | undefined> = [];
    const runner: ProcessRunner = {
      run: vi.fn(async (args: readonly string[], options?: RunOptions) => {
        if (args[0] === 'org' && args[1] === 'list') seenOptions.push(options);
        return { stdout: orgListJson, stderr: '', exitCode: 0 };
      }),
    };
    const adapter = new SalesforceCliAdapter(runner);
    const controller = new AbortController();
    await adapter.loginOrg('demo-uat', undefined, undefined, { signal: controller.signal });
    expect(seenOptions[0]?.signal).toBe(controller.signal);
  });

  it('ignores update and beta notices on a successful REST command', async () => {
    const runner = fakeRunner({
      run: vi.fn(async () => ({ stdout: orgListJson, stderr: cliNotices, exitCode: 0 })),
    });
    const adapter = new SalesforceCliAdapter(runner);

    await expect(adapter.restGet('demo-uat', 'services/data/')).resolves.toBe(orgListJson);
  });

  it('reports the Salesforce API error body instead of advisory CLI notices', async () => {
    const stdout = JSON.stringify([{
      message: 'This feature is not currently enabled for this user type or org: [CdpDataSpace]',
      errorCode: 'FUNCTIONALITY_NOT_ENABLED',
    }]);
    const runner = fakeRunner({
      run: vi.fn(async () => ({ stdout, stderr: cliNotices, exitCode: 1 })),
    });
    const adapter = new SalesforceCliAdapter(runner);

    await expect(adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-spaces'))
      .rejects.toThrow(/FUNCTIONALITY_NOT_ENABLED: This feature is not currently enabled/);
  });

  it('strips advisory notices from stdout on successful REST commands', async () => {
    const runner = fakeRunner({
      run: vi.fn(async () => ({ stdout: `${cliNotices}\n${orgListJson}`, stderr: '', exitCode: 0 })),
    });
    const adapter = new SalesforceCliAdapter(runner);

    await expect(adapter.restGet('demo-uat', 'services/data/')).resolves.toBe(orgListJson);
  });

  it('still extracts the API error body when notices precede it on stdout', async () => {
    const stdout = `${cliNotices}\n${JSON.stringify([{ message: 'The requested resource does not exist', errorCode: 'NOT_FOUND' }])}`;
    const runner = fakeRunner({
      run: vi.fn(async () => ({ stdout, stderr: '', exitCode: 1 })),
    });
    const adapter = new SalesforceCliAdapter(runner);

    await expect(adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-spaces'))
      .rejects.toThrow(/NOT_FOUND: The requested resource does not exist/);
  });

  it('keeps real CLI errors when stripping advisory notices', async () => {
    expect(stripCliNotices(`${cliNotices}\nERROR running api request: authentication expired`))
      .toBe('ERROR running api request: authentication expired');
  });

});

describe('bounded parallel reads (Phase B)', () => {
  afterEach(() => {
    resetCliReadConcurrencyForTests();
  });

  function sharedFlags(runner: ProcessRunner): Array<boolean | undefined> {
    return vi.mocked(runner.run).mock.calls.map(([, options]) => options?.shared);
  }

  it('runs the first read per alias exclusively (warm-up), later reads shared', async () => {
    const runner = fakeRunner();
    const adapter = new SalesforceCliAdapter(runner);
    await adapter.restGet('alias-a', 'services/data/v65.0/ssot/data-spaces');
    await adapter.restGet('alias-a', 'services/data/v65.0/ssot/data-lake-objects');
    await adapter.restGet('alias-b', 'services/data/v65.0/ssot/data-spaces');
    await adapter.restGet('alias-b', 'services/data/v65.0/ssot/data-lake-objects');

    expect(sharedFlags(runner)).toEqual([false, true, false, true]);
  });

  it('disables concurrency and retries once exclusively after an auth-style shared failure', async () => {
    let call = 0;
    const runner = fakeRunner({
      run: vi.fn(async () => {
        call += 1;
        if (call === 2) {
          throw new CliError('COMMAND_FAILED', 'Salesforce CLI command failed: ERROR running api request: authentication expired');
        }
        return { stdout: '{"ok":true}', stderr: '', exitCode: 0 };
      }),
    });
    const adapter = new SalesforceCliAdapter(runner);
    await adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-spaces');
    await expect(adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-lake-objects'))
      .resolves.toBe('{"ok":true}');

    expect(sharedFlags(runner)).toEqual([false, true, false]);
    expect(getCliReadConcurrency()).toBe(1);
    expect(adapter.drainWarnings()).toEqual([expect.objectContaining({
      code: 'CONCURRENCY_DISABLED',
      severity: 'info',
    })]);
    expect(adapter.drainWarnings()).toEqual([]);

    // Later reads stay serial for the rest of the process.
    await adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-streams');
    expect(sharedFlags(runner)).toEqual([false, true, false, false]);
  });

  it('still falls back when a numeric 401 failure is really an expired token', async () => {
    let call = 0;
    const runner = fakeRunner({
      run: vi.fn(async () => {
        call += 1;
        if (call === 2) {
          throw new CliError('COMMAND_FAILED', 'Salesforce CLI command failed: ERROR running api request rest: status code 401 Unauthorized: access token expired');
        }
        return { stdout: '{"ok":true}', stderr: '', exitCode: 0 };
      }),
    });
    const adapter = new SalesforceCliAdapter(runner);
    await adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-spaces');
    await expect(adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-lake-objects'))
      .resolves.toBe('{"ok":true}');

    expect(sharedFlags(runner)).toEqual([false, true, false]);
    expect(getCliReadConcurrency()).toBe(1);
  });

  it('disables concurrency after a shared read returns empty stdout', async () => {
    let call = 0;
    const runner = fakeRunner({
      run: vi.fn(async () => {
        call += 1;
        if (call === 2) return { stdout: '', stderr: '', exitCode: 0 };
        return { stdout: '{"ok":true}', stderr: '', exitCode: 0 };
      }),
    });
    const adapter = new SalesforceCliAdapter(runner);
    await adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-spaces');
    await expect(adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-lake-objects'))
      .resolves.toBe('{"ok":true}');

    expect(sharedFlags(runner)).toEqual([false, true, false]);
    expect(getCliReadConcurrency()).toBe(1);
  });

  it('does not fall back for HTTP-level failures', async () => {
    let call = 0;
    const runner = fakeRunner({
      run: vi.fn(async () => {
        call += 1;
        if (call === 2) {
          throw new CliError('COMMAND_FAILED', 'Salesforce CLI command failed: INTERNAL_ERROR: INTERNAL_ERROR');
        }
        return { stdout: '{"ok":true}', stderr: '', exitCode: 0 };
      }),
    });
    const adapter = new SalesforceCliAdapter(runner);
    await adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-spaces');
    await expect(adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-lake-objects'))
      .rejects.toThrow(/INTERNAL_ERROR/);

    expect(sharedFlags(runner)).toEqual([false, true]);
    expect(getCliReadConcurrency()).toBe(3);
    expect(adapter.drainWarnings()).toEqual([]);
  });

  it('never marks login or org commands shared', async () => {
    const runner = fakeRunner();
    const adapter = new SalesforceCliAdapter(runner);
    await adapter.listOrgs();
    await adapter.displayOrg('demo-uat');
    await adapter.status();
    for (const [, options] of vi.mocked(runner.run).mock.calls) {
      expect(options?.shared).toBeUndefined();
    }
  });
});

describe('SalesforceCliAdapter REST errors', () => {
  it('surfaces an unfiltered mapping INVALID_INPUT body verbatim', async () => {
    const stdout = JSON.stringify([{
      errorCode: 'INVALID_INPUT',
      message: 'DMO or Source Object (CRM) developer Name is missing',
    }]);
    const runner = fakeRunner({
      run: vi.fn(async () => ({ stdout, stderr: cliNotices, exitCode: 1 })),
    });
    const adapter = new SalesforceCliAdapter(runner);

    await expect(adapter.restGet('demo-uat', 'services/data/v65.0/ssot/data-model-object-mappings'))
      .rejects.toThrow(/^Salesforce CLI command failed: INVALID_INPUT: DMO or Source Object \(CRM\) developer Name is missing$/);
  });
});
