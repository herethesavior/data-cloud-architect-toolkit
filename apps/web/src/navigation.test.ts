// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  dropForeignPageParams,
  NAV_GROUPS,
  PAGE_TITLES,
  isLegacyPageHash,
  pageFromLocation,
  pageFromPath,
  pageHref,
  pagePath,
  pageUrl,
  writePagePath,
} from './navigation.ts';

describe('path navigation', () => {
  it('maps real paths and treats unknown paths as Dashboard', () => {
    expect(pageFromPath('/')).toBe('dashboard');
    expect(pageFromPath('/dlos')).toBe('dlos');
    expect(pageFromPath('/data-streams/')).toBe('data-streams');
    expect(pageFromPath('/DOES-NOT-EXIST')).toBe('dashboard');
  });

  it('lists every page in exactly one group, with Catalog separate from Understand', () => {
    const ids = NAV_GROUPS.flatMap((group) => group.items.map((item) => item.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(Object.keys(PAGE_TITLES).sort());
    const group = (label: string) => NAV_GROUPS.find((candidate) => candidate.label === label)!.items.map((item) => item.id);
    expect(group('Understand')).toEqual(expect.arrayContaining(['field-trace', 'data-transforms', 'lineage', 'change-impact']));
    expect(group('Catalog')).toEqual(expect.arrayContaining(['dlos', 'dmos', 'mappings', 'data-streams', 'dictionary']));
    expect(group('Catalog')).not.toContain('field-trace');
  });

  it('drops Field Trace params when leaving the page', () => {
    const url = new URL('https://sfdcat.pages.dev/field-trace?object=A__dlm&field=F__c&dir=both');
    dropForeignPageParams(url, 'field-trace');
    expect(url.searchParams.get('object')).toBe('A__dlm');
    dropForeignPageParams(url, 'dlos');
    expect(url.search).toBe('');
  });

  it('gives every menu item a crawlable href', () => {
    expect(pagePath('dashboard')).toBe('/');
    expect(pageHref('dashboard')).toBe('/');
    expect(pageHref('orgs')).toBe('/orgs');
    expect(pageHref('data-transforms')).toBe('/data-transforms');
    expect(pageHref('change-impact')).toBe('/change-impact');
    expect(pageHref('about')).toBe('/about');
  });

  it('accepts legacy page fragments only when there is no matching path', () => {
    expect(pageFromLocation({ pathname: '/', hash: '' })).toBe('dashboard');
    expect(pageFromLocation({ pathname: '/', hash: '#dlos' })).toBe('dlos');
    expect(pageFromLocation({ pathname: '/', hash: '#/data-streams' })).toBe('data-streams');
    expect(pageFromLocation({ pathname: '/', hash: '#about' })).toBe('about');
    expect(pageFromLocation({ pathname: '/', hash: '#main-content' })).toBe('dashboard');
    expect(pageFromLocation({ pathname: '/help', hash: '#dlos' })).toBe('help');
    expect(isLegacyPageHash('#dlos')).toBe(true);
    expect(isLegacyPageHash('#main-content')).toBe(false);
  });

  it('rewrites the path while preserving query state and clearing fragments', () => {
    const url = pageUrl('dlos', 'https://sfdcat.pages.dev/help?topic=glossary#old');

    expect(url).toBe('/dlos?topic=glossary');
    expect(pageUrl('dashboard', 'https://sfdcat.pages.dev/dlos?view=compact#dlos')).toBe('/?view=compact');
  });

  it('drops every foreign page-owned param, including all Change Impact filters', () => {
    const impactUrl = new URL('https://sfdcat.pages.dev/change-impact?target=dlo%3AA&direction=downstream&depth=all&hops=3&conf=source&groups=mappings&exact=1&space=default&sort=hop&q=foo');
    dropForeignPageParams(impactUrl, 'dashboard');
    expect(impactUrl.search).toBe('');

    // The owning page keeps its params; other pages' params still drop.
    const kept = new URL('https://sfdcat.pages.dev/change-impact?target=dlo%3AA&conf=source&topic=glossary&tab=segments');
    dropForeignPageParams(kept, 'change-impact');
    expect(kept.searchParams.get('target')).toBe('dlo:A');
    expect(kept.searchParams.get('conf')).toBe('source');
    expect(kept.searchParams.has('topic')).toBe(false);
    expect(kept.searchParams.has('tab')).toBe(false);

    const helpUrl = new URL('https://sfdcat.pages.dev/help?topic=glossary&conf=source');
    dropForeignPageParams(helpUrl, 'help');
    expect(helpUrl.searchParams.get('topic')).toBe('glossary');
    expect(helpUrl.searchParams.has('conf')).toBe(false);
  });

  it('pushes and replaces the URL path without a page reload', () => {
    window.history.replaceState(null, '', '/?view=compact#dlos');

    writePagePath('dashboard');
    expect(window.location.pathname).toBe('/');
    expect(window.location.hash).toBe('');
    expect(window.location.search).toBe('?view=compact');

    writePagePath('settings', 'replace');
    expect(window.location.pathname).toBe('/settings');
    expect(window.location.search).toBe('?view=compact');
  });
});
