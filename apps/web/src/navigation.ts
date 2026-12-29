export type Page =
  | 'dashboard'
  | 'orgs'
  | 'data-spaces'
  | 'dlos'
  | 'dmos'
  | 'mappings'
  | 'data-streams'
  | 'data-transforms'
  | 'audiences'
  | 'erd'
  | 'lineage'
  | 'field-trace'
  | 'change-impact'
  | 'dictionary'
  | 'settings'
  | 'help'
  | 'about';

export interface NavItem {
  id: Page;
  label: string;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    label: 'Overview',
    items: [
      { id: 'dashboard', label: 'Dashboard' },
      { id: 'orgs', label: 'Org Connections' },
    ],
  },
  {
    // What Data Cloud does not explain for you: how things are built, where a
    // field comes from, and what a change touches.
    label: 'Understand',
    items: [
      { id: 'field-trace', label: 'Field Trace' },
      { id: 'data-transforms', label: 'Data Transform Explorer' },
      { id: 'lineage', label: 'Data Lineage Explorer' },
      { id: 'change-impact', label: 'Change Impact Analyzer' },
      { id: 'erd', label: 'ERD Explorer' },
      { id: 'audiences', label: 'Audiences & Profiles' },
    ],
  },
  {
    // Lists Data Cloud also shows in Setup. Kept for finding an object quickly
    // and for exports; the Understand views are where DCAT adds explanation.
    label: 'Catalog',
    items: [
      { id: 'data-spaces', label: 'Data Spaces' },
      { id: 'dlos', label: 'DLO Explorer' },
      { id: 'dmos', label: 'DMO Explorer' },
      { id: 'mappings', label: 'Mapping Explorer' },
      { id: 'data-streams', label: 'Data Stream Explorer' },
      { id: 'dictionary', label: 'Data Dictionary' },
    ],
  },
  {
    label: 'Workspace',
    items: [
      { id: 'settings', label: 'Settings & Diagnostics' },
      { id: 'help', label: 'Help' },
      { id: 'about', label: 'About DCAT' },
    ],
  },
];

export const PAGE_TITLES: Record<Page, string> = {
  dashboard: 'Dashboard',
  orgs: 'Org Connections',
  'data-spaces': 'Data Spaces',
  dlos: 'DLO Explorer',
  dmos: 'DMO Explorer',
  mappings: 'Mapping Explorer',
  'data-streams': 'Data Stream Explorer',
  'data-transforms': 'Data Transform Explorer',
  audiences: 'Audiences & Profiles',
  erd: 'ERD Explorer',
  lineage: 'Data Lineage Explorer',
  'field-trace': 'Field Trace',
  'change-impact': 'Change Impact Analyzer',
  dictionary: 'Data Dictionary',
  settings: 'Settings & Diagnostics',
  help: 'Help',
  about: 'About DCAT',
};

const PAGE_IDS = Object.keys(PAGE_TITLES) as Page[];
const PAGE_ID_SET = new Set<string>(PAGE_IDS);

export function isPage(value: string): value is Page {
  return PAGE_ID_SET.has(value);
}

/** Every view has a real, crawlable path. The landing view stays at the root. */
export function pagePath(page: Page): string {
  return page === 'dashboard' ? '/' : `/${page}`;
}

export function pageHref(page: Page): string {
  return pagePath(page);
}

function normalizeSegment(value: string): string {
  return value.replace(/^\/+/, '').replace(/\/+$/, '').trim().toLowerCase();
}

export function pageFromPath(pathname: string): Page {
  const candidate = normalizeSegment(pathname.split('?')[0]);
  return isPage(candidate) ? candidate : 'dashboard';
}

/** Accept old `#page` bookmarks once, then normalize them to real paths. */
function legacyPageFromHash(hash: string): Page | null {
  const candidate = hash.replace(/^#\/?/, '').trim().toLowerCase();
  return isPage(candidate) ? candidate : null;
}

export function pageFromLocation(location: Pick<Location, 'pathname' | 'hash'>): Page {
  const fromPath = pageFromPath(location.pathname);
  if (fromPath !== 'dashboard' || !location.hash) return fromPath;
  return legacyPageFromHash(location.hash) ?? 'dashboard';
}

export function isLegacyPageHash(hash: string): boolean {
  return legacyPageFromHash(hash) !== null;
}

export function pageUrl(page: Page, currentUrl: string): string {
  const url = new URL(currentUrl);
  url.pathname = pagePath(page);
  url.hash = '';
  return `${url.pathname}${url.search}`;
}

/**
 * Params owned by a single page (Help topic, Audiences tab, and every
 * Change Impact filter). Leaving the owning page must drop them all, or
 * they ride along on unrelated pages' URLs and silently resurrect when
 * the user returns — for Change Impact that includes `space`, which would
 * override the shared Data Space choice with a stale page-local value.
 */
const CHANGE_IMPACT_PARAM_KEYS = [
  'target', 'direction', 'depth', 'hops', 'conf', 'groups', 'exact', 'space', 'sort', 'q',
] as const;

const FIELD_TRACE_PARAM_KEYS = ['object', 'field', 'dir'] as const;

export function dropForeignPageParams(url: URL, page: Page): void {
  if (page !== 'help') url.searchParams.delete('topic');
  if (page !== 'field-trace') {
    for (const key of FIELD_TRACE_PARAM_KEYS) url.searchParams.delete(key);
  }
  if (page !== 'audiences') url.searchParams.delete('tab');
  if (page !== 'change-impact') {
    for (const key of CHANGE_IMPACT_PARAM_KEYS) url.searchParams.delete(key);
  }
}

export function writePagePath(page: Page, mode: 'push' | 'replace' = 'push'): void {
  const nextUrl = pageUrl(page, window.location.href);
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl === currentUrl) return;
  if (mode === 'replace') window.history.replaceState(null, '', nextUrl);
  else window.history.pushState(null, '', nextUrl);
}
