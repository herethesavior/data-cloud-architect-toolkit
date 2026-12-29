/**
 * Framework-free page metadata shared by the browser hook and the Pages Worker.
 * The Worker needs these values to serve correct tags to clients that never run
 * JavaScript, so this module must not import React or browser-only helpers.
 */
export const SITE_URL = 'https://sfdcat.pages.dev';

export type SeoPage =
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

export interface PageSeo {
  title: string;
  description: string;
}

const TAGLINE = 'See the architecture. Understand the connections. Make better decisions.';
const BASE_DESCRIPTION = `${TAGLINE} DCAT is a local-first, read-only workbench for Salesforce Data 360 metadata.`;

export const PAGE_SEO: Record<SeoPage, PageSeo> = {
  dashboard: {
    title: 'DCAT | Data Cloud Architect Toolkit',
    description: `${BASE_DESCRIPTION} Start with an overview of the available Data 360 metadata.`,
  },
  orgs: {
    title: 'Org Connections | DCAT',
    description: 'Use the Salesforce CLI authentication already on your machine to explore Data 360 metadata. DCAT does not ask for passwords, tokens, or client secrets.',
  },
  'data-spaces': {
    title: 'Data Spaces | DCAT',
    description: 'Inspect the Data Spaces available in the current Data 360 metadata snapshot.',
  },
  dlos: {
    title: 'DLO Explorer | DCAT',
    description: 'Explore Data Lake Objects and the metadata that describes how data lands in Data 360.',
  },
  dmos: {
    title: 'DMO Explorer | DCAT',
    description: 'Explore Data Model Objects and the relationships that make up the Data 360 data model.',
  },
  mappings: {
    title: 'Mapping Explorer | DCAT',
    description: 'Inspect field mappings between source objects and Data 360 objects.',
  },
  'data-streams': {
    title: 'Data Stream Explorer | DCAT',
    description: 'Review Data Stream configuration, source objects, and ingestion metadata.',
  },
  'data-transforms': {
    title: 'Data Transform Explorer | DCAT',
    description: 'Inspect transformation metadata and how it fits into the data path.',
  },
  audiences: {
    title: 'Audiences & Profiles | DCAT',
    description: 'Review segment, activation, identity resolution, data graph, insight, and data action definitions in Data 360.',
  },
  erd: {
    title: 'ERD Explorer | DCAT',
    description: 'Explore an entity relationship view of Data 360 objects and their connections.',
  },
  lineage: {
    title: 'Data Lineage Explorer | DCAT',
    description: 'Trace source-to-target data lineage and see which relationships are confirmed, derived, or unresolved.',
  },
  'field-trace': {
    title: 'Field Trace | DCAT',
    description: 'Follow one Data 360 field back to its sources or forward to what it feeds, through every mapping and transform that names it.',
  },
  'change-impact': {
    title: 'Change Impact Analyzer | DCAT',
    description: 'Review upstream and downstream dependencies for a DLO, DMO, field, or relationship before changing Data 360 metadata.',
  },
  dictionary: {
    title: 'Data Dictionary | DCAT',
    description: 'Search field-level metadata across Data 360 objects in one local reference.',
  },
  settings: {
    title: 'Settings & Diagnostics | DCAT',
    description: 'Review DCAT diagnostics and control themes, cached metadata, saved layouts, and local data.',
  },
  help: {
    title: 'Help & documentation | DCAT',
    description: 'Find setup guidance, after-Hypercare support steps, privacy and status details, terminology, and contact information for DCAT.',
  },
  about: {
    title: 'About DCAT | Data Cloud Architect Toolkit',
    description: `${BASE_DESCRIPTION} Read the product story: discovery, business alignment, post-Hypercare handover, evidence, and boundaries.`,
  },
};

/** Mirrors the app's real paths without importing the browser navigation module. */
export function seoPath(page: SeoPage): string {
  return page === 'dashboard' ? '/' : `/${page}`;
}

/** Only exact, known page paths receive page-specific tags. */
export function seoPageFromPath(pathname: string): SeoPage | null {
  const segment = pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!segment) return 'dashboard';
  return Object.prototype.hasOwnProperty.call(PAGE_SEO, segment) ? segment as SeoPage : null;
}
