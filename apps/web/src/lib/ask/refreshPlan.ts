import { RESOURCE_FAMILIES } from '@dcat/core';
import type { ResourceFamily } from '@dcat/core';
import { describeRefreshFamilies, isFullRefresh, REFRESH_GROUPS } from '../refreshScope.ts';

/**
 * Refreshing is the one thing the assistant can ask for that is not a read, so it is held to a
 * stricter rule: the model can only PROPOSE a refresh. A proposal is data, and the person's click on
 * a button the page draws is what runs it. That keeps the approval outside the model's reasoning, as
 * Salesforce's own architecture guidance for agents recommends, because an instruction to "ask first"
 * is only a suggestion that text in the org (a label, a formula) could talk the model out of.
 *
 * What a proposal can name is a fixed list, never a free path or a command.
 */

export const REFRESH_TARGETS = [
  'all',
  'spaces',
  'dlos',
  'dmos',
  'mappings',
  'streams',
  'transforms',
  'insights',
  'segments',
  'activations',
  'identity',
  'graphs',
  'actions',
] as const;

export type RefreshTarget = (typeof REFRESH_TARGETS)[number];

/** Families each target reloads. Joined families come from the same groups the page buttons use. */
const TARGET_FAMILIES: Record<RefreshTarget, readonly ResourceFamily[]> = {
  all: RESOURCE_FAMILIES,
  spaces: ['data-spaces'],
  dlos: REFRESH_GROUPS.dlos,
  dmos: REFRESH_GROUPS.dmos,
  mappings: REFRESH_GROUPS.mappings,
  streams: REFRESH_GROUPS.streams,
  transforms: REFRESH_GROUPS.transforms,
  insights: ['calculated-insights'],
  segments: ['segments'],
  activations: ['activations', 'activation-targets'],
  identity: ['identity-resolutions'],
  graphs: ['data-graphs'],
  actions: ['data-actions', 'data-action-targets'],
};

const TARGET_LABELS: Record<RefreshTarget, string> = {
  all: 'the whole inventory',
  spaces: 'data spaces',
  dlos: 'DLOs',
  dmos: 'DMOs',
  mappings: 'mappings',
  streams: 'data streams',
  transforms: 'data transforms',
  insights: 'calculated insights',
  segments: 'segments',
  activations: 'activations',
  identity: 'identity resolution',
  graphs: 'data graphs',
  actions: 'data actions',
};

export interface RefreshProposal {
  /** What was asked for, in plain words ("DMOs and mappings"). */
  asked: string;
  targets: RefreshTarget[];
  /** Everything that will be reloaded, in the order the app loads them. */
  families: ResourceFamily[];
  /** What reloads on top of what was asked, so nothing happens that the person was not told about. */
  alsoReloads: string[];
  /** The whole inventory is being reloaded. */
  everything: boolean;
  /** Why, in the proposer's words (shortened). */
  reason: string;
}

export function isRefreshTarget(value: unknown): value is RefreshTarget {
  return typeof value === 'string' && (REFRESH_TARGETS as readonly string[]).includes(value);
}

function joinWords(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  if (words.length === 2) return `${words[0]} and ${words[1]}`;
  return `${words.slice(0, -1).join(', ')}, and ${words.at(-1)}`;
}

/** Turn a list of targets into one proposal. Unknown targets are dropped; an empty list is no proposal. */
export function planRefresh(requested: readonly unknown[], reason = ''): RefreshProposal | null {
  const targets = [...new Set(requested.filter(isRefreshTarget))];
  if (targets.length === 0) return null;
  const wanted = new Set<ResourceFamily>(targets.flatMap((target) => TARGET_FAMILIES[target]));
  const families = RESOURCE_FAMILIES.filter((family) => wanted.has(family));
  const everything = targets.includes('all') || isFullRefresh(families);
  // The families named directly by the person, so the rest can be reported as "also reloads".
  const named = new Set<ResourceFamily>(targets.flatMap((target) => TARGET_FAMILIES[target].slice(0, target === 'activations' || target === 'actions' ? 2 : 1)));
  const alsoReloads = everything ? [] : families.filter((family) => !named.has(family));
  return {
    asked: everything ? 'the whole inventory' : joinWords(targets.map((target) => TARGET_LABELS[target])),
    targets,
    families: [...families],
    alsoReloads: alsoReloads.length > 0 ? [describeRefreshFamilies(alsoReloads)] : [],
    everything,
    reason: reason.replace(/\s+/g, ' ').trim().slice(0, 200),
  };
}

const SYNONYMS: [RefreshTarget, RegExp][] = [
  ['dlos', /\b(dlos?|data lake objects?|lake objects?)\b/i],
  ['dmos', /\b(dmos?|data model objects?|model objects?)\b/i],
  ['mappings', /\bmappings?\b/i],
  ['streams', /\b(data )?streams?\b/i],
  ['transforms', /\b(data )?transforms?\b/i],
  ['insights', /\b(calculated )?insights?\b/i],
  ['segments', /\bsegments?\b/i],
  ['activations', /\bactivations?\b/i],
  ['identity', /\bidentity( resolution)?\b/i],
  ['graphs', /\bdata graphs?\b|\bgraphs?\b/i],
  ['actions', /\bdata actions?\b/i],
  ['spaces', /\bdata spaces?\b/i],
];

/**
 * Words that may sit around the names of the things to refresh without changing what is being asked, including the
 * small words of "everything in the org" and "all the metadata for my org".
 */
const FILLER = /\b(?:the|my|our|all|every|each|of|and|in|on|for|to|at|with|now|again|please|everything|whole|entire|inventory|org|metadata|definitions?|lists?|objects?|data|from|salesforce|this|these|them|it)\b/gi;

/**
 * "refresh the DMOs" typed into the Ask box. Recognised here, with no model involved, so it works before a
 * model is connected and a model can never be the thing that decides to run it. It only fires for a short
 * imperative sentence made of the things to refresh; a real question ("why did the refresh fail?") or a request
 * for an answer ("update me on the stream health") goes to the model as usual.
 */
export function parseRefreshCommand(text: string): RefreshTarget[] | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 90 || trimmed.includes('?')) return null;
  const match = /^(?:please\s+)?(?:can you\s+|could you\s+)?(?:re-?fresh|re-?load|re-?fetch|update)\s+(?:the\s+|my\s+|all\s+)?(.+)$/i.exec(trimmed);
  if (!match) return null;
  const rest = match[1]!.replace(/[.!]+$/, '');
  // Only a sentence made of the things to refresh is a command. "Update me on the stream health" is a request
  // for an answer that happens to contain a noun, and it goes to the model.
  const leftover = SYNONYMS.reduce((remaining, [, pattern]) => remaining.replace(new RegExp(pattern.source, 'gi'), ' '), rest).replace(/['\u2019]s\b/gi, '').replace(FILLER, ' ').replace(/[^a-z]+/gi, ' ').trim();
  if (leftover) return null;
  if (/\b(everything|all|whole|entire|inventory|org|metadata)\b/i.test(`${trimmed}`) && !SYNONYMS.some(([, pattern]) => pattern.test(rest))) return ['all'];
  const targets = SYNONYMS.filter(([, pattern]) => pattern.test(rest)).map(([target]) => target);
  // Streams matches "data streams" and "streams"; data graphs and data actions beat the bare words they contain.
  const unique = [...new Set(targets)];
  return unique.length > 0 ? unique : null;
}
