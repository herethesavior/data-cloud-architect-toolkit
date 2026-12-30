/**
 * Run the assistant against a REAL model and check its answers with code.
 *
 *   DCAT_EVAL_API_KEY=... npm run eval:ask
 *   DCAT_EVAL_PROVIDER=openai-compatible DCAT_EVAL_BASE_URL=http://localhost:11434/v1 DCAT_EVAL_MODEL=llama3 npm run eval:ask
 *
 * Options: --yes (do not ask before spending), --dry-run (show the plan, make no calls), --only=golden|skills,
 * --filter=text (only cases whose id or question contains it), --json=path (write the results).
 *
 * It spends real money on your provider account, so it shows what it will do and waits for a "y". It is
 * never run by tests or CI. The questions use the sample inventory, so it needs no Salesforce org.
 */
import { createInterface } from 'node:readline/promises';
import { writeFileSync } from 'node:fs';
import { createProvider } from '../../apps/web/src/lib/ask/providers/index.ts';
import { providerScope } from '../../apps/web/src/lib/ask/settings.ts';
import { addUsage, AskError, DEFAULT_ASK_SETTINGS, EMPTY_USAGE } from '../../apps/web/src/lib/ask/types.ts';
import type { LlmUsage, ProviderId } from '../../apps/web/src/lib/ask/types.ts';
import { GOLDEN, SKILL_TRIGGERS } from './cases.ts';
import { grade, gradeSkillTrigger } from './grade.ts';
import type { Verdict } from './grade.ts';
import { allBuiltinSkills, evalSettings, runCase } from './harness.ts';

interface Job {
  id: string;
  question: string;
  run: () => Promise<{ verdict: Verdict; usage: LlmUsage; calls: number }>;
}

function option(name: string): string | undefined {
  const hit = process.argv.find((arg: string) => arg.startsWith(`--${name}=`));
  return hit?.slice(name.length + 3);
}
const flag = (name: string) => process.argv.includes(`--${name}`);

async function main() {
  const provider = (process.env.DCAT_EVAL_PROVIDER ?? 'anthropic') as ProviderId;
  const model = process.env.DCAT_EVAL_MODEL ?? (provider === 'anthropic' ? DEFAULT_ASK_SETTINGS.model : '');
  const baseUrl = process.env.DCAT_EVAL_BASE_URL ?? '';
  const key = process.env.DCAT_EVAL_API_KEY ?? null;
  const settings = evalSettings({ provider, model, baseUrl });
  settings.keyScope = providerScope(settings);

  const only = option('only');
  const filter = option('filter')?.toLowerCase();
  const skills = await allBuiltinSkills();
  const jobs: Job[] = [];

  if (!only || only === 'golden') {
    for (const testCase of GOLDEN) {
      jobs.push({
        id: testCase.id,
        question: testCase.question,
        run: async () => {
          const result = await runCase(testCase, { provider: await llm(), settings });
          return { verdict: grade(testCase, result), usage: result.usage, calls: result.calls };
        },
      });
    }
  }
  if (!only || only === 'skills') {
    for (const trigger of SKILL_TRIGGERS) {
      for (const [shouldLoad, questions] of [[true, trigger.should], [false, trigger.shouldNot]] as const) {
        questions.forEach((question, index) => {
          jobs.push({
            id: `skill:${trigger.skill}:${shouldLoad ? 'should' : 'should-not'}-${index + 1}`,
            question,
            run: async () => {
              const result = await runCase({ question }, { provider: await llm(), settings, skills });
              const id = `skill:${trigger.skill}:${shouldLoad ? 'should' : 'should-not'}-${index + 1}`;
              return { verdict: gradeSkillTrigger(id, { skill: trigger.skill, shouldLoad }, result), usage: result.usage, calls: result.calls };
            },
          });
        });
      }
    }
  }
  const selected = filter ? jobs.filter((job) => job.id.toLowerCase().includes(filter) || job.question.toLowerCase().includes(filter)) : jobs;

  let cached: Awaited<ReturnType<typeof createProvider>> | null = null;
  async function llm() {
    cached ??= await createProvider(settings, key);
    return cached;
  }

  const rounds = 7;
  console.log(`\nDCAT assistant evaluation\n  provider: ${provider}${baseUrl ? ` (${baseUrl})` : ''}\n  model:    ${model || '(not set)'}\n  questions: ${selected.length} (up to ${rounds + 1} requests each; usually 2 to 4)\n`);
  if (selected.length === 0) {
    console.log('Nothing matches. Check --only and --filter.');
    return 2;
  }
  if (flag('dry-run')) {
    for (const job of selected) console.log(`  ${job.id}: ${job.question}`);
    console.log('\nDry run: no requests were made.');
    return 0;
  }
  if (!key && provider === 'anthropic') {
    console.error('Set DCAT_EVAL_API_KEY to your provider key. It is read from the environment and never written anywhere.');
    return 2;
  }
  if (!flag('yes')) {
    if (!process.stdin.isTTY) {
      console.error('This spends real money and needs a yes. Run it in a terminal, or pass --yes.');
      return 2;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question('This sends real requests to your provider and uses tokens you pay for. Continue? (y/N) ')).trim().toLowerCase();
    rl.close();
    if (answer !== 'y' && answer !== 'yes') {
      console.log('Cancelled. Nothing was sent.');
      return 0;
    }
  }

  const rows: { verdict: Verdict; question: string; usage: LlmUsage; calls: number; error?: string }[] = [];
  let usage: LlmUsage = { ...EMPTY_USAGE };
  for (const job of selected) {
    process.stdout.write(`  ${job.id} ... `);
    try {
      const outcome = await job.run();
      usage = addUsage(usage, outcome.usage);
      rows.push({ ...outcome, question: job.question });
      console.log(outcome.verdict.pass ? 'pass' : `FAIL\n      ${outcome.verdict.reasons.join('\n      ')}`);
    } catch (error) {
      const message = error instanceof AskError ? `${error.message}${error.hint ? ` ${error.hint}` : ''}` : error instanceof Error ? error.message : 'unknown error';
      rows.push({ verdict: { id: job.id, pass: false, reasons: [message] }, question: job.question, usage: { ...EMPTY_USAGE }, calls: 0, error: message });
      console.log(`ERROR\n      ${message}`);
      // A rejected key or model will fail every question the same way: stop instead of spending on the rest.
      if (error instanceof AskError && ['auth', 'model', 'no-key'].includes(error.code)) break;
    }
  }

  const passed = rows.filter((row) => row.verdict.pass).length;
  console.log(`\n${passed} of ${rows.length} passed. Tokens: ${usage.inputTokens.toLocaleString()} in (${usage.cachedInputTokens.toLocaleString()} from cache), ${usage.outputTokens.toLocaleString()} out.`);
  const json = option('json');
  if (json) {
    writeFileSync(json, JSON.stringify({ provider, model, at: new Date().toISOString(), passed, total: rows.length, usage, results: rows.map((row) => ({ id: row.verdict.id, pass: row.verdict.pass, reasons: row.verdict.reasons, question: row.question, calls: row.calls })) }, null, 2));
    console.log(`Results written to ${json}.`);
  }
  return passed === rows.length ? 0 : 1;
}

main().then((code) => { process.exitCode = code; }, (error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 2;
});
