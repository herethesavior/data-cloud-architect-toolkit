import { useEffect, useState } from 'react';
import { Badge, Panel, SearchField, Tabs } from '../components/ui/index.ts';
import type { BadgeTone } from '../components/ui/index.ts';
import { navigateFromLink } from '../components/AppShell.tsx';
import { Icon } from '../components/Icon.tsx';
import type { IconName } from '../components/Icon.tsx';
import { PageIntro } from '../components/PageIntro.tsx';
import { pagePath } from '../navigation.ts';
import type { Page } from '../navigation.ts';

interface HelpPageProps {
  onNavigate: (page: Page) => void;
}

const REPOSITORY_URL = 'https://github.com/herethesavior/data-cloud-architect-toolkit';
const ISSUES_URL = `${REPOSITORY_URL}/issues`;
const LINKEDIN_URL = 'https://www.linkedin.com/in/ryanjoshuadc';

const TOPIC_IDS = ['start', 'connect', 'explore', 'status', 'glossary', 'about'] as const;
type TopicId = (typeof TOPIC_IDS)[number];
const DEFAULT_TOPIC: TopicId = 'start';

function topicFromUrl(): TopicId {
  const requested = new URLSearchParams(window.location.search).get('topic');
  return TOPIC_IDS.find((id) => id === requested) ?? DEFAULT_TOPIC;
}

interface ExternalLinkProps {
  href: string;
  label: string;
  description: string;
  primary?: boolean;
}

function ExternalLink({ href, label, description, primary = false }: ExternalLinkProps) {
  const openLabel = `${label} (opens in a new tab)`;
  return (
    <div className="rounded-lg border border-line bg-surface-alt p-3">
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={openLabel}
        title={openLabel}
        className={`${primary ? 'btn-primary' : 'btn-secondary'} w-full`}
      >
        <span>{label}</span>
        <Icon name="arrowRight" size={16} />
      </a>
      <p className="mt-2 text-xs text-ink-soft">{description}</p>
    </div>
  );
}

function PanelTitle({ icon, title, description }: { icon: IconName; title: string; description?: string }) {
  return (
    <div className="flex items-start gap-3">
      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-brand-soft text-brand">
        <Icon name={icon} size={18} />
      </span>
      <div className="min-w-0">
        <h2 className="text-base font-semibold text-ink">{title}</h2>
        {description ? <p className="mt-1 max-w-3xl text-sm text-ink-soft">{description}</p> : null}
      </div>
    </div>
  );
}

const quickAnswers = [
  {
    question: 'What do I need to get started?',
    answer: 'Nothing for demo mode - it uses labelled sample data and works offline. Live mode reads metadata through Salesforce CLI on this machine, or through your local bridge when you use the hosted site.',
  },
  {
    question: 'Can DCAT change anything in my org?',
    answer: 'No. Metadata discovery is read-only. DCAT never writes, deploys, ingests, or activates metadata, and exports are generated locally. Org login is handled by Salesforce CLI on your machine.',
  },
  {
    question: 'Where should I begin?',
    answer: 'Open the Dashboard for a health snapshot, then pick the explorer that matches your question. The Explore & trace tab maps common questions to the right view.',
  },
  {
    question: 'What do I use after Hypercare?',
    answer: 'Use DCAT to confirm current metadata, trace source-to-target paths, review changes, and export diagrams for internal runbooks. Discovery stays read-only.',
  },
  {
    question: 'Will I see customer or transaction records?',
    answer: 'Never. DCAT reads configuration and schema metadata only.',
  },
];

const firstSteps: { title: string; body: string; action: string; page: Page }[] = [
  {
    title: 'Explore the sample inventory',
    body: 'Start in demo mode. No Salesforce CLI, org, or network access to Salesforce is needed.',
    action: 'Open Dashboard',
    page: 'dashboard',
  },
  {
    title: 'Follow one path end to end',
    body: 'Trace a source connector through streams, DLOs, transforms, and DMOs in a single grounded view.',
    action: 'Open Data Lineage Explorer',
    page: 'lineage',
  },
  {
    title: 'Bring your own org',
    body: 'Connect an org, then check Discovery Health before you trust what an explorer is showing you.',
    action: 'Open Org Connections',
    page: 'orgs',
  },
];

const supportSteps = [
  {
    title: 'Confirm the handover',
    body: 'Compare the documented design with the metadata that is actually in the org before the delivery team steps away.',
  },
  {
    title: 'Onboard the customer team',
    body: 'Trace one source-to-target path in Data Lineage Explorer and inspect the DLOs, DMOs, mappings, and transforms behind it.',
  },
  {
    title: 'Support ongoing changes',
    body: 'Refresh the snapshot as the org evolves, review dependencies before a change, and export diagrams for internal runbooks.',
  },
];

const editions: { title: string; description: string; icon: IconName }[] = [
  {
    title: 'Local edition',
    description: 'The full workbench runs on your computer. Salesforce login happens in Salesforce CLI on that same machine.',
    icon: 'monitor',
  },
  {
    title: 'Hosted edition',
    description: 'The public site pairs with a small local bridge. Salesforce login still happens in Salesforce CLI on the machine running that bridge. Check the paired bridge version in Settings & Diagnostics.',
    icon: 'plug',
  },
];

const connectSteps = [
  {
    title: 'Pick a mode',
    body: 'Use the switch in the header. Demo needs no setup; live reads an authenticated org from Salesforce CLI, or from the local bridge when hosted.',
  },
  {
    title: 'Select an org',
    body: 'Choose an alias in the header picker, or connect a new one in Org Connections. Credentials stay in Salesforce CLI - DCAT never sees them.',
  },
  {
    title: 'Check Discovery Health',
    body: 'Each metadata family reports its own retrieval status. A failure in one family never hides successful results from another.',
  },
];

const statusRows: { status: string; tone: BadgeTone; meaning: string; action: string }[] = [
  {
    status: 'Not Started',
    tone: 'neutral',
    meaning: 'Discovery has not reached this family yet.',
    action: 'Wait for the inventory to finish. If it remains, refresh and check diagnostics.',
  },
  {
    status: 'Available',
    tone: 'success',
    meaning: 'The family returned metadata successfully.',
    action: 'No action needed.',
  },
  {
    status: 'Partial',
    tone: 'warning',
    meaning: 'Some metadata was returned; the rest may be missing.',
    action: 'Read the item message, then refresh the inventory.',
  },
  {
    status: 'Unsupported',
    tone: 'warning',
    meaning: 'The endpoint or Data 360 feature is unavailable for this org or user.',
    action: 'Confirm Data 360 is enabled, then check the API version in Settings & Diagnostics.',
  },
  {
    status: 'Forbidden',
    tone: 'danger',
    meaning: 'The CLI user lacks permission for this endpoint.',
    action: 'Ask your admin for metadata API access. Other families keep their results.',
  },
  {
    status: 'Error',
    tone: 'danger',
    meaning: 'The request failed before it could finish.',
    action: 'Refresh the inventory, then check diagnostics if it repeats.',
  },
];

const explorerRows: { question: string; label: string; shows: string; page: Page }[] = [
  {
    question: 'Can I just ask in plain English?',
    label: 'Ask about this org (Home)',
    shows: 'Type a question and your own AI model answers from the metadata in this org, with sources you can open. It works while the inventory is still loading: name an object by its exact API name and it is read straight from your org',
    page: 'dashboard',
  },
  {
    question: 'What objects exist, and which fields do they have?',
    label: 'DLO Explorer',
    shows: 'Ingested objects with fields and provenance',
    page: 'dlos',
  },
  {
    question: 'How is a unified model structured?',
    label: 'DMO Explorer',
    shows: 'Model objects, fields, and relationships',
    page: 'dmos',
  },
  {
    question: 'How do fields move from source to target?',
    label: 'Mapping Explorer',
    shows: 'Grounded field-level mappings',
    page: 'mappings',
  },
  {
    question: 'Where does ingested data land?',
    label: 'Data Stream Explorer',
    shows: 'Connectors, target DLOs, cadence, and status',
    page: 'data-streams',
  },
  {
    question: 'What prepares the data before it is modelled?',
    label: 'Data Transform Explorer',
    shows: 'How each transform filters, joins, and calculates, in plain language, plus lineage, schedules, and run history',
    page: 'data-transforms',
  },
  {
    question: 'How do objects relate to one another?',
    label: 'ERD Explorer',
    shows: 'Confirmed and inferred relationships',
    page: 'erd',
  },
  {
    question: 'What is the whole path, end to end?',
    label: 'Data Lineage Explorer',
    shows: 'Sources -> streams -> DLOs -> transforms -> DMOs',
    page: 'lineage',
  },
  {
    question: 'Where does this field come from, or what does it feed?',
    label: 'Field Trace',
    shows: 'One field followed through mappings, transforms, KPIs, and audience rules',
    page: 'field-trace',
  },
  {
    question: 'What would a change affect before I make it?',
    label: 'Change Impact Analyzer',
    shows: 'Grounded upstream and downstream dependencies for a DLO, DMO, field, or relationship',
    page: 'change-impact',
  },
];

const linkLegend = [
  {
    className: 'border-solid',
    label: 'Named in metadata',
    detail: 'The link is written in the current snapshot - for example a stream target or a declared mapping.',
  },
  {
    className: 'border-dashed',
    label: 'Derived by DCAT',
    detail: 'DCAT connected grounded references or name patterns into a relationship. It is labelled as derived, never presented as a declared edge.',
  },
  {
    className: 'border-dotted',
    label: 'Missing reference',
    detail: 'Metadata names an object that is absent from this snapshot. It appears as a gap, not as an invented node.',
  },
];

const navigationTips = [
  'The header picker switches the active org. Open Org Connections from the sidebar to authenticate a new alias.',
  'Search metadata from anywhere with Ctrl K (Cmd+K on Mac).',
  'Filter and search inside each explorer instead of scanning every row.',
  'Pick a Data Space once in any explorer: the choice is shared by the DLO, DMO, Mapping, Stream, Transform, Audiences & Profiles, Data Dictionary, ERD, and Lineage pages for that org and remembered on this device. Lists hide objects with no recorded Data Space while a space is chosen (the graphs keep them visible); All data spaces clears it, and following a link to a specific item clears it too so the item is never hidden behind the filter.',
  'Use Change Impact Analyzer to review direct and all-path dependencies before a change; the result is limited to metadata named in the current snapshot.',
  'On the canvases, drag nodes, zoom, pan, and use Fit to frame the graph.',
  'ERD and Lineage layouts, node positions, and viewports persist per org, and their Data Space filter follows the shared choice above. Change Impact settings stay in the URL, so a copied link reopens the same review.',
  'Adjust palette, text size, and density in Settings & Diagnostics without changing metadata.',
  'Exports are generated locally and only when you choose a format.',
];

const evidenceItems = [
  {
    title: 'Named in metadata',
    icon: 'check' as const,
    body: 'The object or link is explicitly present in the metadata returned by Salesforce CLI.',
  },
  {
    title: 'Derived by DCAT',
    icon: 'route' as const,
    body: 'DCAT connected two grounded facts. Derived items are labelled and can be filtered out.',
  },
  {
    title: 'Missing reference',
    icon: 'warning' as const,
    body: 'A reference points to something the snapshot does not contain. DCAT shows the missing name instead of guessing.',
  },
];

const privacyItems: { title: string; body: string; icon: IconName }[] = [
  {
    title: 'Salesforce CLI owns login',
    body: 'DCAT never asks for passwords, security tokens, SFDX auth URLs, client IDs, client secrets, or encryption keys. Salesforce CLI stores the authorization on your machine; DCAT displays and caches the non-secret username that CLI returns.',
    icon: 'lock',
  },
  {
    title: 'The browser never runs sf',
    body: 'Hosted mode uses an outbound bridge that polls the Worker over HTTPS. No inbound port or tunnel to your machine is opened.',
    icon: 'shield',
  },
  {
    title: 'Typed operations only',
    body: 'The relay accepts only cli.status, org.list, org.connect, inventory.start, inventory.status, transform.get, mode.set, compatibility.set, and bridge.update. Metadata reads are GET-only, with no arbitrary command, URL proxy, shell, or SOQL.',
    icon: 'route',
  },
  {
    title: 'Definitions only',
    body: 'DCAT reads definitions only: the SQL behind a calculated insight and the filter rule behind a segment, with personal-looking values masked. It never reads segment members, activation data, profiles, graph data, action trigger conditions, or the endpoint settings of an action target.',
    icon: 'shield',
  },
  {
    title: 'The AI assistant is optional and yours',
    body: 'It is local mode only and sends nothing until you connect a provider. Once connected, your question and short results of lookups run in your browser go to the provider and model you chose, never to DCAT. The snapshot itself is never sent. Settings shows exactly what was last sent.',
    icon: 'lock',
  },
  {
    title: 'Skills are instructions, never code',
    body: 'A skill is a short set of written instructions you can add in Settings. DCAT never runs anything from it and a skill cannot give the assistant a new tool or permission: the read-only tools, the source checking and the limits shown with each answer are fixed in code. You read a skill before it can be turned on, a change to its text needs a new approval, and, while it is on, its name and one-line description go to your provider with each question, with its full text sent only when it is used. Answers say which skill guided them.',
    icon: 'shield',
  },
  {
    title: 'Output is redacted',
    body: 'Credential-shaped values are redacted before output is returned or stored, and the UI replaces technical error detail with plain-language next steps. The connector never reads the Salesforce CLI credential store.',
    icon: 'check',
  },
  {
    title: 'Hosted sessions expire',
    body: 'A session uses an HttpOnly, Secure, SameSite cookie. KV holds session and relay state, not Salesforce credentials, and sessions expire automatically.',
    icon: 'clock',
  },
  {
    title: 'No hosted OAuth',
    body: '/api/auth/* routes are intentionally removed and return 404. Demo data is labelled Demo and never appears under a live label.',
    icon: 'info',
  },
];

const glossaryGroups: { title: string; terms: { term: string; definition: string }[] }[] = [
  {
    title: 'Data model',
    terms: [
      {
        term: 'Data Space',
        definition: 'A logical boundary that groups metadata objects and defines ownership in Data 360. Most explorers share one Data Space choice per org: pick a space once and the list pages open filtered to it. A mapping takes its space from its target DMO (source DLO as fallback), and a Data Action Target — which carries no space of its own — from the data actions that use it.',
      },
      {
        term: 'Data Lake Object (DLO)',
        definition: 'A raw ingested object. DLOs are the starting point for most source-to-target lineage in DCAT.',
      },
      {
        term: 'Data Model Object (DMO)',
        definition: 'A unified model object that downstream Data 360 experiences consume.',
      },
      {
        term: 'Mapping',
        definition: 'A grounded source-to-target relationship, usually from DLO fields to DMO fields. DCAT does not infer mappings that metadata does not provide.',
      },
      {
        term: 'Calculated Insight',
        definition: 'A computed metric over one or more Data Model Objects. DCAT stores its name, status, run state, source objects, and how it is calculated (the SQL and the formula behind each field) — never the rows it produces — and shows a source that is missing from the snapshot as a Missing reference.',
      },
      {
        term: 'Segment',
        definition: 'An audience definition built on a Data Model Object. DCAT stores only its name, status, publish state, and the object it is built on — never who is in it — and shows a missing source object as a Missing reference.',
      },
      {
        term: 'Activation',
        definition: 'A published use of a Segment: it sends segment members to a target. DCAT stores only the segment and target names — never the members or the data that was sent.',
      },
      {
        term: 'Activation Target',
        definition: 'A destination an Activation sends a Segment to, such as an email platform. DCAT stores only its name, platform, and status — never its connection settings.',
      },
      {
        term: 'Identity Resolution',
        definition: 'Rules that match records from source objects into one unified profile (the unified DMO), sometimes through a link DMO. DCAT stores the rules and object names only — never profile counts or the profiles themselves.',
      },
      {
        term: 'Data Graph',
        definition: 'A graph of related objects anchored on a primary object, used to traverse relationships. DCAT stores only the participating object names — never the graph data, field lists, or filter criteria.',
      },
      {
        term: 'Data Action',
        definition: 'An automation that reacts when records in a source object or data graph change, then sends something to a target. DCAT stores only the source, graph, and target names — never the trigger conditions or the data that was sent.',
      },
      {
        term: 'Data Action Target',
        definition: 'A destination a Data Action sends to, such as a webhook or another system. DCAT stores only its name, type, and status — never its endpoint settings.',
      },
      {
        term: 'Cardinality',
        definition: 'How many rows relate to how many: 1:1 one-to-one · 1:N one-to-many · N:1 many-to-one · M:N many-to-many · Not provided means Salesforce did not state it, so DCAT shows none. Salesforce currently documents ManyToOne and OneToOne; DCAT also reads 1:N and M:N spellings if a source supplies them. N:1 reads source → target — an observation from live data, not a documented guarantee.',
      },
    ],
  },
  {
    title: 'Movement',
    terms: [
      {
        term: 'Data Stream',
        definition: 'An ingestion path with a source connector, target DLO, status, and cadence when those details are exposed.',
      },
      {
        term: 'Data Transform',
        definition: 'A batch or streaming step that prepares data. DCAT shows its definition, lineage, schedule, and run history only when metadata exposes them.',
      },
      {
        term: 'ERD Explorer',
        definition: 'A relationship view that separates confirmed and inferred edges and lets you filter by certainty. The Objects selector switches between DMO only, DLO only, and DLO + DMO; dotted flow arrows show mappings and transforms moving data.',
      },
      {
        term: 'Data Lineage Explorer',
        definition: 'An end-to-end view of source systems, streams, DLOs, mappings, transforms, and DMOs. Solid links are Named in metadata, dashed links are Derived by DCAT, and missing references appear as gaps.',
      },
      {
        term: 'Flow vs relationship',
        definition: 'Mapping and transform arrows show data moving; they have no cardinality. Relationship arrows show object links and may carry a cardinality.',
      },
      {
        term: 'Change Impact Analyzer',
        definition: 'A review of upstream and downstream dependencies for one selected DLO, DMO, field, or relationship. Choose 1 hop or all paths (optionally capped at a maximum hop count), filter by grounding, review group, data space, and exact field links, and read labels that separate Named in metadata, Derived by DCAT, inferred, and missing results. Every item shows its full step-by-step path, a Before you change checklist summarizes what to clear, and the visible result can be exported as Markdown, CSV, JSON, or plain text. Filters live in the URL, so a copied link reopens the same review; the Data Space filter beside the target picker starts from the shared per-org choice when a link does not name one, and changing it here updates that shared choice.',
      },
    ],
  },
  {
    title: 'Evidence & health',
    terms: [
      {
        term: 'Discovery Health',
        definition: 'The per-family retrieval summary. It uses Available, Partial, Unsupported, Forbidden, Error, and Not Started labels instead of treating an empty result as success.',
      },
      {
        term: 'Provenance',
        definition: 'The source endpoint, API version, retrieval time, and confidence attached to a metadata finding.',
      },
      {
        term: 'Gap',
        definition: 'A metadata reference to an object that is not present in the loaded snapshot. Gaps are shown explicitly so a missing answer is never mistaken for an empty result.',
      },
      {
        term: 'Certainty',
        definition: 'How sure DCAT is about a relationship: Confirmed means Salesforce metadata states it, Inferred means DCAT derived it from field naming patterns, and Unknown means the snapshot does not say. Certainty is separate from grounding and from cardinality.',
      },
      {
        term: 'Grounding',
        definition: 'Where a link comes from: Named in metadata means the snapshot states it directly, Derived by DCAT means DCAT connected two grounded facts, and Missing reference means something named in the metadata is not present in the snapshot.',
      },
      {
        term: 'Skill',
        definition: 'Written guidance for one kind of question, in the open SKILL.md format, that you can turn on in Settings. It changes how the assistant approaches and words an answer, never what it is allowed to do or what your org contains. Start one with the Skill picker or by typing a slash and its name.',
      },
      {
        term: 'Named in metadata link',
        definition: 'A relationship written directly in the metadata, shown with a solid line in the explorers.',
      },
    ],
  },
];

export function HelpPage({ onNavigate }: HelpPageProps) {
  const [activeTopic, setActiveTopic] = useState<TopicId>(topicFromUrl);
  const [termFilter, setTermFilter] = useState('');

  useEffect(() => {
    const syncTopicFromUrl = () => setActiveTopic(topicFromUrl());
    window.addEventListener('popstate', syncTopicFromUrl);
    return () => window.removeEventListener('popstate', syncTopicFromUrl);
  }, []);

  const changeTopic = (id: string) => {
    const next = TOPIC_IDS.find((topic) => topic === id) ?? DEFAULT_TOPIC;
    // Re-selecting the active topic is not a navigation; pushing another
    // identical entry would make the first Back press a no-op.
    if (next === activeTopic) return;
    setActiveTopic(next);
    const url = new URL(window.location.href);
    if (next === DEFAULT_TOPIC) url.searchParams.delete('topic');
    else url.searchParams.set('topic', next);
    url.pathname = pagePath('help');
    url.hash = '';
    window.history.pushState(null, '', `${url.pathname}${url.search}`);
  };

  const query = termFilter.trim().toLowerCase();
  const matchedGroups = glossaryGroups
    .map((group) => ({
      ...group,
      terms: group.terms.filter((term) => `${term.term} ${term.definition}`.toLowerCase().includes(query)),
    }))
    .filter((group) => group.terms.length > 0);
  const matchedTerms = matchedGroups.reduce((total, group) => total + group.terms.length, 0);

  const tabs = [
    {
      id: 'start',
      label: 'Start here',
      content: (
        <div className="space-y-5">
          <Panel>
            <PanelTitle
              icon="info"
              title="Quick answers"
              description="The questions people ask most before and after they explore a real org."
            />
            <dl className="mt-4 space-y-3">
              {quickAnswers.map((item) => (
                <div key={item.question} className="rounded-lg border border-line bg-surface-alt p-3">
                  <dt className="text-sm font-semibold text-ink">{item.question}</dt>
                  <dd className="mt-1 text-sm leading-6 text-ink-soft">{item.answer}</dd>
                </div>
              ))}
            </dl>
          </Panel>

          <Panel>
            <PanelTitle
              icon="dashboard"
              title="Your first five minutes"
              description="Each step opens the view it describes, so you can follow along immediately."
            />
            <ol className="mt-4 space-y-3">
              {firstSteps.map((step, index) => (
                <li key={step.title} className="grid gap-3 rounded-lg border border-line bg-surface-alt p-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                  <div className="flex min-w-0 gap-3">
                    <span className="grid size-7 shrink-0 place-items-center rounded-full bg-brand-soft text-xs font-semibold text-brand">
                      {index + 1}
                    </span>
                    <div className="min-w-0">
                      <p className="font-medium text-ink">{step.title}</p>
                      <p className="mt-1 text-sm text-ink-soft">{step.body}</p>
                    </div>
                  </div>
                  <a href={pagePath(step.page)} onClick={(event) => navigateFromLink(event, step.page, onNavigate)} className="btn-secondary sm:justify-self-end">
                    {step.action}
                  </a>
                </li>
              ))}
            </ol>
          </Panel>

          <Panel>
            <PanelTitle
              icon="shield"
              title="After Hypercare: customer-owned support"
              description="How the incoming team keeps the architecture clear once the support period ends."
            />
            <ol className="mt-4 space-y-3">
              {supportSteps.map((step, index) => (
                <li key={step.title} className="flex gap-3 rounded-lg border border-line bg-surface-alt p-3">
                  <span className="grid size-7 shrink-0 place-items-center rounded-full bg-brand-soft text-xs font-semibold text-brand">
                    {index + 1}
                  </span>
                  <div className="min-w-0">
                    <p className="font-medium text-ink">{step.title}</p>
                    <p className="mt-1 text-sm text-ink-soft">{step.body}</p>
                  </div>
                </li>
              ))}
            </ol>
            <div className="mt-4 flex flex-wrap gap-2">
              <a href={pagePath('about')} onClick={(event) => navigateFromLink(event, 'about', onNavigate)} className="btn-secondary">
                <Icon name="arrowRight" size={15} />
                Read the handover use case
              </a>
              <a href={pagePath('change-impact')} onClick={(event) => navigateFromLink(event, 'change-impact', onNavigate)} className="btn-quiet">
                Open Change Impact Analyzer
              </a>
            </div>
          </Panel>
        </div>
      ),
    },
    {
      id: 'connect',
      label: 'Connect & refresh',
      content: (
        <div className="space-y-5">
          <Panel>
            <PanelTitle icon="plug" title="Two editions, one workflow" description="Both editions read the same metadata and offer the same labelled demo mode." />
            <div className="mt-4 grid gap-3 md:grid-cols-2">
              {editions.map((edition) => (
                <div key={edition.title} className="rounded-lg border border-line bg-surface-alt p-4">
                  <p className="flex items-center gap-2 font-semibold text-ink">
                    <Icon name={edition.icon} size={18} className="text-brand" />
                    {edition.title}
                  </p>
                  <p className="mt-2 text-sm text-ink-soft">{edition.description}</p>
                </div>
              ))}
            </div>
          </Panel>

          <Panel>
            <PanelTitle icon="layers" title="Connect in three steps" />
            <ol className="mt-4 space-y-3">
              {connectSteps.map((step, index) => (
                <li key={step.title} className="flex gap-3 rounded-lg border border-line bg-surface-alt p-3">
                  <span className="grid size-7 shrink-0 place-items-center rounded-full bg-brand-soft text-xs font-semibold text-brand">
                    {index + 1}
                  </span>
                  <div className="min-w-0">
                    <p className="font-medium text-ink">{step.title}</p>
                    <p className="mt-1 text-sm text-ink-soft">{step.body}</p>
                  </div>
                </li>
              ))}
            </ol>
            <div className="mt-4 flex flex-wrap gap-2">
              <a href={pagePath('orgs')} onClick={(event) => navigateFromLink(event, 'orgs', onNavigate)} className="btn-primary">
                <Icon name="plug" size={16} />
                Open Org Connections
              </a>
              <a href={pagePath('settings')} onClick={(event) => navigateFromLink(event, 'settings', onNavigate)} className="btn-secondary">
                Settings & Diagnostics
              </a>
            </div>
          </Panel>

          <Panel>
            <PanelTitle
              icon="refresh"
              title="Refresh and caching"
              description="DCAT uses the API version saved on the bridge: DCAT-recommended v67.0 by default, latest available, or a curated specific version. Demo mode stays on v65.0."
            />
            <p className="mt-4 max-w-3xl text-sm leading-6 text-ink-soft">
              Open Settings & Diagnostics to see the Salesforce CLI and API versions DCAT is using. Saving a version there
              reloads metadata while keeping the rows already on screen. Salesforce CLI updates stay manual: the page shows a
              copyable command for the machine that runs the bridge.
            </p>
            <p className="mt-4 max-w-3xl text-sm leading-6 text-ink-soft">
              Org lists and inventory snapshots are saved in this browser and restored after a reload, so menu navigation does
              not retrieve them again. The Updated chip shows the inventory snapshot's age; a warning dot means a live snapshot
              is old. Use Refresh to retrieve current metadata. Cancel stops the browser wait; in hosted mode the bridge task
              continues and keeps the relay busy until it finishes. A failure in one metadata family never erases another
              family's results.
            </p>
          </Panel>

          <Panel>
            <PanelTitle
              icon="warning"
              title="Statuses, explained"
              description="Find the label in Discovery Health on the Dashboard, then use the last column as your next step."
            />
            <ul className="mt-4 space-y-2">
              {statusRows.map((row) => (
                <li key={row.status} className="grid gap-2 rounded-lg border border-line bg-surface-alt p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                  <div className="flex items-center gap-2">
                    <Badge tone={row.tone} dot>{row.status}</Badge>
                    <span className="text-xs text-ink-soft">{row.meaning}</span>
                  </div>
                  <p className="text-sm text-ink-soft">{row.action}</p>
                </li>
              ))}
            </ul>
          </Panel>
        </div>
      ),
    },
    {
      id: 'explore',
      label: 'Explore & trace',
      content: (
        <div className="space-y-5">
          <Panel>
            <PanelTitle
              icon="graph"
              title="Pick the view for your question"
              description="Most views use the same inventory snapshot. Transform details are fetched on demand and may include references that are not in the snapshot."
            />
            <ul className="mt-4 space-y-2">
              {explorerRows.map((row) => (
                <li key={row.label} className="grid gap-3 rounded-lg border border-line bg-surface-alt p-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-ink">{row.question}</p>
                    <p className="mt-1 text-xs text-ink-soft">{row.label} · {row.shows}</p>
                  </div>
                  <a href={pagePath(row.page)} onClick={(event) => navigateFromLink(event, row.page, onNavigate)} className="btn-quiet sm:justify-self-end">
                    Open
                    <Icon name="arrowRight" size={15} />
                  </a>
                </li>
              ))}
            </ul>
          </Panel>

          <Panel>
            <PanelTitle
              icon="route"
              title="Read the links honestly"
              description="Line style tells you how strongly a connection is grounded. Some links are inferred from metadata patterns and field names, but they are always labelled as derived."
            />
            <ul className="mt-4 space-y-3">
              {linkLegend.map((item) => (
                <li key={item.label} className="flex gap-3 rounded-lg border border-line bg-surface-alt p-3">
                  <span aria-hidden="true" className={`mt-3 h-0 w-8 shrink-0 border-t-2 ${item.className} border-brand`} />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-ink">{item.label}</p>
                    <p className="mt-1 text-sm text-ink-soft">{item.detail}</p>
                  </div>
                </li>
              ))}
            </ul>
          </Panel>

          <Panel>
            <PanelTitle
              icon="graph"
              title="ERD objects, flow, and cardinality"
              description="The ERD Objects selector switches between DMO only (the default), DLO only, and DLO + DMO, so medallion chains such as DLO → transform → cleaned DLO → mapping → DMO become visible. Dotted neutral arrows are flow — mappings and transforms moving data — and carry no cardinality; choosing a cardinality filter hides them. The legend under Relationship detail explains 1:1, 1:N, N:1, M:N, and Not provided; N:1 reads source → target. Flow arrows between the same pair of objects aggregate into one connector listing every mapping or transform carrying it, and a transform whose metadata does not say which input feeds which output draws no arrow (the count is noted under the canvas; the Lineage Explorer shows the transform-mediated path). Trace (Off, Full path, Upstream, Downstream) highlights the selected object's path and dims the rest, as in Lineage. In full screen, Hide controls collapses the toolbar so the diagram takes nearly the whole window; Show controls (or leaving full screen) brings it back. The Lineage Explorer offers the same full-screen hide/show controls. The ERD toolbar Data Space filter narrows the drawn objects at any size (objects with no recorded Data Space stay visible); above 150 objects the ERD asks you to narrow the view by Data Space or an API-name pattern instead of drawing everything at once. The Data Lineage Explorer shares the same guard above 200 visible steps. In both explorers, the API-name pattern filter (starts with, ends with, contains, is exactly, or does not contain) shows only the objects from one naming family — for example, starts with EDP_ — across the implementations sharing a Data Space; it matches API names only, case-insensitively, and applies to the current session."
            />
          </Panel>

          <Panel>
            <PanelTitle icon="search" title="Get around faster" />
            <ul className="mt-4 grid gap-2 sm:grid-cols-2">
              {navigationTips.map((tip) => (
                <li key={tip} className="flex gap-2 rounded-lg border border-line bg-surface-alt p-3 text-sm text-ink-soft">
                  <Icon name="check" size={15} className="mt-0.5 shrink-0 text-success" />
                  <span>{tip}</span>
                </li>
              ))}
            </ul>
          </Panel>
        </div>
      ),
    },
    {
      id: 'status',
      label: 'Status & privacy',
      content: (
        <div className="space-y-5">
          <Panel>
            <PanelTitle
              icon="shield"
              title="How DCAT labels evidence"
              description="A missing answer is shown as missing, never quietly replaced with a guess."
            />
            <ul className="mt-4 grid gap-3 sm:grid-cols-3">
              {evidenceItems.map((item) => (
                <li key={item.title} className="rounded-lg border border-line bg-surface-alt p-3">
                  <p className="flex items-center gap-2 font-medium text-ink">
                    <Icon name={item.icon} size={16} className="text-ink-soft" />
                    {item.title}
                  </p>
                  <p className="mt-1 text-sm text-ink-soft">{item.body}</p>
                </li>
              ))}
            </ul>
            <p className="mt-4 max-w-3xl text-sm text-ink-soft">
              Read metadata with allowlisted, read-only Salesforce CLI commands. DCAT shows the source endpoint,
              API version, retrieval time, and confidence behind a finding, and it marks unsupported, forbidden, and
              partial results explicitly.
            </p>
          </Panel>

          <Panel>
            <PanelTitle icon="lock" title="Privacy by boundary" description="Concretely, what DCAT can and cannot reach." />
            <ul className="mt-4 grid gap-3 sm:grid-cols-2">
              {privacyItems.map((item) => (
                <li key={item.title} className="rounded-lg border border-line bg-surface-alt p-3">
                  <p className="flex items-center gap-2 font-medium text-ink">
                    <Icon name={item.icon} size={16} className="text-ink-soft" />
                    {item.title}
                  </p>
                  <p className="mt-1 text-sm text-ink-soft">{item.body}</p>
                </li>
              ))}
            </ul>
          </Panel>

          <Panel className="border-warning/20 bg-warning-soft">
            <h2 className="flex items-center gap-2 font-semibold text-ink">
              <Icon name="warning" size={17} className="text-warning" /> Limits to know
            </h2>
            <p className="mt-2 max-w-3xl text-sm text-ink-soft">
              Operational controls such as audit logging and a formal retention policy are not part of this release.
              Add them before using the hosted edition for regulated data. Report security issues privately through the
              repository's security advisory feature, and never include real credentials or customer data in a report.
            </p>
          </Panel>
        </div>
      ),
    },
    {
      id: 'glossary',
      label: 'Glossary',
      content: (
        <div className="space-y-5">
          <Panel>
            <PanelTitle
              icon="book"
              title="Terms you will see in the explorers"
              description="Filter by term or definition, or browse by group."
            />
            <SearchField
              className="mt-4 max-w-sm"
              value={termFilter}
              onChange={setTermFilter}
              label="Filter glossary terms"
              placeholder="Filter terms..."
            />
            <p className="mt-2 text-xs text-ink-soft" aria-live="polite">
              Showing {matchedTerms} of {glossaryGroups.reduce((total, group) => total + group.terms.length, 0)} terms
            </p>
            {matchedGroups.length > 0 ? (
              <div className="mt-4 space-y-5">
                {matchedGroups.map((group) => (
                  <section key={group.title}>
                    <h3 className="label-xs">{group.title}</h3>
                    <dl className="mt-2 grid gap-x-8 gap-y-4 md:grid-cols-2">
                      {group.terms.map((entry) => (
                        <div key={entry.term} className="border-l-2 border-line pl-3">
                          <dt className="text-sm font-semibold text-ink">{entry.term}</dt>
                          <dd className="mt-1 text-sm text-ink-soft">{entry.definition}</dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                ))}
              </div>
            ) : (
              <p className="mt-4 rounded-lg border border-line bg-surface-alt p-3 text-sm text-ink-soft">
                No glossary terms match "{termFilter}". Try a shorter word such as "mapping" or "gap".
              </p>
            )}
          </Panel>
          <Panel className="flex items-start gap-3 border-info/20 bg-info-soft">
            <Icon name="info" size={18} className="mt-0.5 shrink-0 text-info" />
            <p className="text-sm text-ink-soft">
              DCAT shows configuration and schema metadata only. It never queries or displays customer records.
            </p>
          </Panel>
        </div>
      ),
    },
    {
      id: 'about',
      label: 'About & contact',
      content: (
        <div className="space-y-5">
          <Panel>
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
              <span className="grid size-14 shrink-0 place-items-center rounded-xl bg-brand-soft text-base font-semibold text-brand">
                RJ
              </span>
              <div className="min-w-0">
                <p className="label-xs">Created by</p>
                <h2 className="mt-1 text-lg font-semibold text-ink">Ryan Joshua Dela Cruz</h2>
                <p className="mt-0.5 text-sm font-medium text-brand">Technical Architect at Salesforce</p>
              </div>
            </div>
            <p className="mt-4 rounded-lg border border-line bg-surface-alt px-3 py-2 text-xs text-ink-soft">
              Created in a personal capacity. DCAT is not an official Salesforce product.
            </p>
            <div className="mt-5 flex flex-col gap-3 border-t border-line pt-5 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-ink">Looking for the product story?</p>
                <p className="mt-1 text-xs text-ink-soft">
                  Why DCAT exists, how discovery works, and what is planned next.
                </p>
              </div>
              <a href={pagePath('about')} onClick={(event) => navigateFromLink(event, 'about', onNavigate)} className="btn-secondary">
                <Icon name="arrowRight" size={15} />
                Read the product story
              </a>
            </div>
          </Panel>

          <Panel>
            <h2 className="text-lg font-semibold text-ink">Get in touch</h2>
            <p className="mt-1 text-sm text-ink-soft">
              Bug reports and feature requests are best tracked in the repository. For professional background, use
              LinkedIn. Both links open in a new tab.
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              <ExternalLink
                href={ISSUES_URL}
                label="Open GitHub Issues"
                description="Report a bug, request a feature, or ask a question."
                primary
              />
              <ExternalLink
                href={REPOSITORY_URL}
                label="View the repository"
                description="Source and setup instructions."
              />
              <ExternalLink
                href={LINKEDIN_URL}
                label="Connect on LinkedIn"
                description="Professional profile and background."
              />
            </div>
          </Panel>
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-5">
      <PageIntro
        className=""
        title="Help"
        description="Start with a quick answer, find the right explorer, then understand how DCAT labels evidence."
        meta={<Badge tone="brand" dot>Read-only · Local-first</Badge>}
      />
      <Panel>
        <Tabs items={tabs} label="Help topics" activeId={activeTopic} onActiveChange={changeTopic} />
      </Panel>
    </div>
  );
}
