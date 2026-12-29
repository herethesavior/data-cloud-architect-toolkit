import type { MouseEvent } from 'react';
import type { InventorySnapshot } from '@dcat/core';
import { Icon } from './Icon.tsx';
import type { IconName } from './Icon.tsx';
import { Panel, SectionHeading } from './ui/index.ts';
import { pageHref } from '../navigation.ts';
import type { Page } from '../navigation.ts';

interface Question {
  id: string;
  title: string;
  hint: string;
  page: Page;
  tab?: string;
  icon: IconName;
  stat: string | null;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

/** What DCAT can answer from this snapshot, in the words a business user would use. */
export function buildQuestions(inventory: InventorySnapshot): Question[] {
  const fieldLinks = inventory.dataTransforms.reduce((sum, transform) => sum + (transform.fieldFlow?.length ?? 0), 0)
    + inventory.mappings.reduce((sum, mapping) => sum + mapping.fieldMappings.length, 0);
  const explained = inventory.dataTransforms.filter((transform) => (transform.fieldFlow?.length ?? 0) > 0).length;
  const insights = (inventory.calculatedInsights ?? []).filter((insight) => insight.expression || (insight.fields ?? []).length > 0).length;
  const rules = (inventory.segments ?? []).filter((segment) => segment.criteriaText).length;
  const definitions = [
    insights > 0 ? plural(insights, 'KPI definition') : null,
    rules > 0 ? plural(rules, 'audience rule') : null,
  ].filter(Boolean).join(' · ');

  return [
    {
      id: 'field-origin',
      title: 'Where does a field come from?',
      hint: 'Follow one field back to its sources, or forward to what it feeds.',
      page: 'field-trace',
      icon: 'route',
      stat: fieldLinks > 0 ? `${plural(fieldLinks, 'field-level link')} to follow` : null,
    },
    {
      id: 'output-built',
      title: 'How is this output built?',
      hint: 'See each filter, join, and formula in a transform, in plain language.',
      page: 'data-transforms',
      icon: 'sparkles',
      stat: explained > 0 ? `${plural(explained, 'transform')} explained step by step` : null,
    },
    {
      id: 'change-impact',
      title: 'What would break if I change something?',
      hint: 'List the mappings, transforms, KPIs, and audiences a change touches.',
      page: 'change-impact',
      icon: 'shield',
      stat: null,
    },
    {
      id: 'definitions',
      title: 'How is a KPI or audience defined?',
      hint: 'Read the calculation behind an insight or the rule behind a segment.',
      page: 'audiences',
      tab: 'insights',
      icon: 'book',
      stat: definitions || null,
    },
    {
      id: 'relationships',
      title: 'How do the objects relate?',
      hint: 'See which relationships are confirmed and which DCAT inferred.',
      page: 'erd',
      icon: 'graph',
      stat: null,
    },
  ];
}

interface QuestionCardsProps {
  inventory: InventorySnapshot;
  onOpen: (event: MouseEvent<HTMLAnchorElement>, page: Page, tab?: string) => void;
}

/**
 * Entry points phrased as questions. Each opens the view that answers it, so a
 * business user can start from what they want to know instead of from a list
 * of object types.
 */
export function QuestionCards({ inventory, onOpen }: QuestionCardsProps) {
  const questions = buildQuestions(inventory);
  return (
    <Panel aria-labelledby="question-cards-heading">
      <SectionHeading
        id="question-cards-heading"
        title="What do you want to know?"
        description="Pick a question. DCAT opens the view that answers it, using only what this org's metadata names."
      />
      <ul className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-label="Questions DCAT can answer">
        {questions.map((question) => (
          <li key={question.id}>
            <a
              href={pageHref(question.page) + (question.tab ? `?tab=${question.tab}` : '')}
              onClick={(event) => onOpen(event, question.page, question.tab)}
              className="flow-chip h-full w-full flex-col items-start gap-1.5 p-3.5"
            >
              <span className="flex items-center gap-2 text-sm font-semibold text-ink">
                <Icon name={question.icon} size={17} className="text-brand" />
                {question.title}
              </span>
              <span className="text-xs text-ink-soft">{question.hint}</span>
              {question.stat ? <span className="text-xs font-medium text-brand">{question.stat}</span> : null}
            </a>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
