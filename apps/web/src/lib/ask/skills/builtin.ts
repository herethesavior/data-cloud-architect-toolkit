import { prepareSkill } from './importSkill.ts';
import { compareText } from './types.ts';
import type { SkillRecord } from './types.ts';

/**
 * Skills that ship with DCAT. They are trusted (they are part of the app) and still start turned off:
 * every skill adds a line to what the assistant reads on each question, so the person chooses.
 *
 * Written to Anthropic's skill-writing guidance: a third-person description that says what the skill
 * does and when to use it, a short body that states the outcome and the order that matters, and no
 * explanation of things the assistant already knows. They name DCAT's own tools because they are
 * DCAT-specific. They contain no backticks or template markers so they stay plain text.
 */

const INHERITED_ORG = `---
name: reviewing-an-inherited-org
description: Gives a new owner a structured first review of a Data 360 org: what it holds, where its data comes from, what looks broken, stale or unused, and what to look at first. Use when someone has inherited or is new to an org and asks for an overview, a handover summary, a health review, or where to start.
---

# Reviewing an inherited org

The reader should finish knowing what this org holds, what needs attention, and what to look at first.

## Approach
1. Call org_overview first. Report the totals, the data spaces and the main sources in a few lines.
2. Call health_check. Separate what is broken (failed or never-run streams, failed transforms, insights, segments or activations) from what is only stale or unused. Say that "unused" is inferred from links, not proven.
3. Call list_gaps. Mention a missing link only when it affects a finding.
4. For the one or two most serious findings, use describe_object or explain_transform to say what each one feeds, so the reader sees why it matters.

## Answer shape
- One sentence on the size and shape of the org.
- "Needs attention first": at most five items, worst first. Cite each record and say why it matters.
- "Good to know": the main sources, the data spaces, and how much of the model is mapped.
- "What DCAT cannot see": copy the limits from the overview, so nobody assumes run history or record counts were checked.

## Care
- Stale and unused are signals, not verdicts. Word them as "worth checking".
- If part of the inventory is still loading, say which part and that the picture may change.
`;

const TRANSFORM_DOCS = `---
name: documenting-a-transform
description: Explains a data transform in business terms: its purpose, its inputs, its filters and joins, and the fields it produces. Use when someone asks how a transform works, wants it documented or handed over, or wants to know what a transform does and why.
---

# Documenting a transform

Write what a colleague who has never opened the transform needs to know, in business terms first and API names second.

## Approach
1. Use find_objects to get the exact name, then call explain_transform for the whole transform.
2. For any output field the reader cares about, call explain_transform again with that field, or trace_field upstream for where it started.
3. Use analyze_impact downstream to say what depends on the result.

## Answer shape
- **Purpose**: one sentence on what the transform produces and for whom.
- **Inputs**: the objects it reads.
- **What it does**: filters, joins and calculations in the order they happen. Quote filter conditions, join keys and formulas exactly as the tools returned them.
- **Outputs**: the fields it writes, with the ones that are calculated called out.
- **Feeds**: what uses the result.

## Care
- Do not guess a purpose that the steps do not show. If the purpose is unclear, describe what the steps do and say the purpose is not stated.
- If step detail is still loading, say so rather than summarising from the header alone.
`;

const SEGMENTS = `---
name: auditing-segments-and-activations
description: Reviews audiences and where they are sent: what each segment selects, which data it depends on, and which activations use it. Use when someone asks what audiences exist, what a segment includes, who uses a segment, or whether an activation looks risky or out of date.
---

# Auditing segments and activations

Help the reader understand who is selected, from what data, and where the audience goes.

## Approach
1. Use find_objects with type segment (and type activation when asked about destinations) to list what exists.
2. For each segment that matters, call get_definition with kind segment to read its rule as conditions.
3. Call analyze_impact on the objects a rule depends on, so the reader sees what a change to that data would affect.
4. Call health_check with focus problems to see whether any segment or activation is failing.

## Answer shape
- A table with one row per segment: name, what it selects (one line), the main objects it depends on, and where it is activated.
- Then the two or three things most worth a second look.

## Care
- Describe criteria exactly as returned. Do not infer who "would" be in a segment from its name.
- You only see definitions, never the people in them or how many there are. Say that if asked for counts.
`;

const MAPPING = `---
name: reviewing-mapping-coverage
description: Checks how well source data is connected to the data model: which streams and lake objects feed model objects, which model objects have no source, and which fields are mapped. Use when someone asks about mapping coverage, missing mappings, unmapped data, or whether the data model is fully populated.
---

# Reviewing mapping coverage

Show where data is connected to the model and where it is not.

## Approach
1. Call org_overview for the mapping coverage figures.
2. Call list_gaps for objects and links that are missing.
3. Call health_check with focus unused to find lake objects nothing reads and model objects nothing fills.
4. For the two or three largest gaps, call describe_object to name the fields involved.

## Answer shape
- One line on overall coverage.
- "Model objects with no source": the objects, most important first.
- "Lake objects not reaching the model": the objects and which stream feeds each.
- One suggestion for where to start.

## Care
- A missing link may mean the data is simply not needed. Say "no mapping found", not "broken".
- If mappings are still loading, say the coverage is partial.
`;

export const BUILTIN_SKILL_SOURCES: readonly string[] = [INHERITED_ORG, TRANSFORM_DOCS, SEGMENTS, MAPPING];

let cached: Promise<SkillRecord[]> | null = null;

/** The skills that ship with DCAT, parsed with the same checks as any other skill. */
export function builtinSkills(): Promise<SkillRecord[]> {
  cached ??= Promise.all(
    BUILTIN_SKILL_SOURCES.map(async (text) => {
      const prepared = await prepareSkill([{ path: 'SKILL.md', text }], { source: 'builtin', now: () => new Date(0) });
      if (!prepared.ok || !prepared.record) throw new Error(`A built-in skill is invalid: ${prepared.errors.join(' ')}`);
      return prepared.record;
    }),
  ).then((records) => records.sort((a, b) => compareText(a.name, b.name)))
    // A failure must not be remembered for the life of the page: the next question tries again.
    .catch((error: unknown) => {
      cached = null;
      throw error;
    });
  return cached;
}
