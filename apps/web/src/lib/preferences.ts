export type ModePreference = 'demo' | 'live';

/** Canvas positions from the currently mounted nodes win; saved positions for filtered-out nodes are kept. */
export function mergeSavedPositions<T>(saved: Record<string, T>, current: Record<string, T>): Record<string, T> {
  return { ...saved, ...current };
}

const MODE_KEY = 'dcat.mode';
const ORG_KEY = 'dcat.selectedOrg';
const HIDDEN_ORGS_KEY = 'dcat.hiddenOrgs';
const THEME_KEY = 'dcat.theme';
const THEME_PALETTE_KEY = 'dcat.themePalette';
const FONT_SIZE_KEY = 'dcat.fontSize';
const DENSITY_KEY = 'dcat.density';
const SIDEBAR_KEY = 'dcat.sidebarCollapsed';
const OPTIONAL_FAMILIES_KEY = 'dcat.optionalFamilies';
const DRAWER_FULL_WIDTH_KEY = 'dcat.drawerFullWidth';
const DEMO_WELCOME_KEY = 'dcat.demoWelcomeDismissed';
const DARK_QUERY = '(prefers-color-scheme: dark)';
const ORG_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
const MAX_HIDDEN_ORGS = 200;

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';
export type ThemePalette = 'forest' | 'midnight';
export type FontSizePreference = 'small' | 'medium' | 'large';
export type DensityPreference = 'comfortable' | 'compact';

export interface AppearanceSettings {
  palette: ThemePalette;
  fontSize: FontSizePreference;
  density: DensityPreference;
}

function getStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Preference writes are best-effort (like the ERD/Lineage saves): a full or
 * readonly localStorage must never throw into boot effects or click handlers.
 */
function safeGetItem(key: string): string | null {
  try {
    return getStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function safeSetItem(key: string, value: string): void {
  try {
    getStorage()?.setItem(key, value);
  } catch { /* Storage full/readonly: keep the in-memory state only. */ }
}

function safeRemoveItem(key: string): void {
  try {
    getStorage()?.removeItem(key);
  } catch { /* Storage full/readonly: keep the in-memory state only. */ }
}

export function getModePreference(): ModePreference | null {
  const value = safeGetItem(MODE_KEY);
  return value === 'demo' || value === 'live' ? value : null;
}

export function setModePreference(mode: ModePreference): void {
  safeSetItem(MODE_KEY, mode);
}

export function getSelectedOrg(): string | null {
  return safeGetItem(ORG_KEY) ?? null;
}

export function setSelectedOrg(alias: string | null): void {
  if (alias) safeSetItem(ORG_KEY, alias);
  else safeRemoveItem(ORG_KEY);
}

/** Orgs hidden from DCAT are browser-local; Salesforce CLI auth is untouched. */
export function getHiddenOrgs(): string[] {
  const raw = safeGetItem(HIDDEN_ORGS_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter(
      (alias): alias is string => typeof alias === 'string' && ORG_ALIAS_PATTERN.test(alias),
    ))].slice(0, MAX_HIDDEN_ORGS);
  } catch {
    return [];
  }
}

export function setHiddenOrgs(aliases: readonly string[]): void {
  const valid = [...new Set(aliases.filter((alias) => ORG_ALIAS_PATTERN.test(alias)))].slice(0, MAX_HIDDEN_ORGS);
  if (valid.length === 0) safeRemoveItem(HIDDEN_ORGS_KEY);
  else safeSetItem(HIDDEN_ORGS_KEY, JSON.stringify(valid));
}

/** Audience/profile definitions load by default; this is the Settings opt-out. */
export function getLoadOptionalFamilies(): boolean {
  return safeGetItem(OPTIONAL_FAMILIES_KEY) !== 'false';
}

export function setLoadOptionalFamilies(enabled: boolean): void {
  if (enabled) safeRemoveItem(OPTIONAL_FAMILIES_KEY);
  else safeSetItem(OPTIONAL_FAMILIES_KEY, 'false');
}

export function getSidebarCollapsed(): boolean {
  return safeGetItem(SIDEBAR_KEY) === 'true';
}

export function setSidebarCollapsed(collapsed: boolean): void {
  if (collapsed) safeSetItem(SIDEBAR_KEY, 'true');
  else safeRemoveItem(SIDEBAR_KEY);
}

export function getDrawerFullWidth(): boolean {
  return safeGetItem(DRAWER_FULL_WIDTH_KEY) === 'true';
}

export function setDrawerFullWidth(fullWidth: boolean): void {
  if (fullWidth) safeSetItem(DRAWER_FULL_WIDTH_KEY, 'true');
  else safeRemoveItem(DRAWER_FULL_WIDTH_KEY);
}

/** The "you are looking at sample data" card on Home stays away once it has been dismissed. */
export function getDemoWelcomeDismissed(): boolean {
  return safeGetItem(DEMO_WELCOME_KEY) === 'true';
}

export function setDemoWelcomeDismissed(dismissed: boolean): void {
  if (dismissed) safeSetItem(DEMO_WELCOME_KEY, 'true');
  else safeRemoveItem(DEMO_WELCOME_KEY);
}

export function getThemePreference(): ThemePreference {
  const value = safeGetItem(THEME_KEY);
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

export function setThemePreference(theme: ThemePreference): void {
  safeSetItem(THEME_KEY, theme);
}

export function clearThemePreference(): void {
  safeRemoveItem(THEME_KEY);
}

export function getThemePalette(): ThemePalette {
  const value = safeGetItem(THEME_PALETTE_KEY);
  return value === 'midnight' ? 'midnight' : 'forest';
}

export function setThemePalette(palette: ThemePalette): void {
  safeSetItem(THEME_PALETTE_KEY, palette);
}

export function clearThemePalette(): void {
  safeRemoveItem(THEME_PALETTE_KEY);
}

export function getFontSizePreference(): FontSizePreference {
  const value = safeGetItem(FONT_SIZE_KEY);
  return value === 'small' || value === 'large' ? value : 'medium';
}

export function setFontSizePreference(fontSize: FontSizePreference): void {
  safeSetItem(FONT_SIZE_KEY, fontSize);
}

export function clearFontSizePreference(): void {
  safeRemoveItem(FONT_SIZE_KEY);
}

export function getDensityPreference(): DensityPreference {
  return safeGetItem(DENSITY_KEY) === 'compact' ? 'compact' : 'comfortable';
}

export function setDensityPreference(density: DensityPreference): void {
  safeSetItem(DENSITY_KEY, density);
}

export function clearDensityPreference(): void {
  safeRemoveItem(DENSITY_KEY);
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  if (preference !== 'system') return preference;
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light';
  return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light';
}

/** Keep browser chrome in step with the active theme without duplicating palette values. */
function syncThemeColor(): void {
  if (typeof document === 'undefined') return;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const canvas = getComputedStyle(document.documentElement).getPropertyValue('--color-canvas').trim();
  if (meta && canvas) meta.content = canvas;
}

/**
 * Apply the resolved theme to the document and follow system changes while the
 * preference is 'system'. Returns a cleanup function for the active listener.
 */
export function applyTheme(
  preference: ThemePreference,
  onResolve?: (theme: ResolvedTheme) => void,
): () => void {
  const apply = (theme: ResolvedTheme) => {
    document.documentElement.dataset.theme = theme;
    syncThemeColor();
    onResolve?.(theme);
  };

  apply(resolveTheme(preference));

  if (preference !== 'system' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }

  const query = window.matchMedia(DARK_QUERY);
  const listener = (event: MediaQueryListEvent) => apply(event.matches ? 'dark' : 'light');
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

/** Mirror appearance preferences onto the root element so every CSS token sees them. */
export function applyAppearance({ palette, fontSize, density }: AppearanceSettings): void {
  const root = document.documentElement;
  root.dataset.palette = palette;
  root.dataset.fontSize = fontSize;
  root.dataset.density = density;
  syncThemeColor();
}
