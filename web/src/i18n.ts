import { useSyncExternalStore } from 'react';
import { viCore } from './i18n/vi-core';
import { viConnections } from './i18n/vi-connections';
import { viTasks } from './i18n/vi-tasks';
import { viConversation } from './i18n/vi-conversation';

export type AppLanguage = 'en' | 'vi';
export type TranslateParams = Record<string, string | number>;

const PREFERENCES_KEY = 'chatcmd.preferences';
const listeners = new Set<() => void>();

const vi: Record<string, string> = { ...viCore, ...viConnections, ...viTasks, ...viConversation };

function interpolate(value: string, params?: TranslateParams) {
  if (!params) return value;
  return value.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => params[key] === undefined ? match : String(params[key]));
}

export function resolveAppLanguage(_browserLanguage?: string, stored?: unknown): AppLanguage {
  if (stored === 'vi' || stored === 'en') return stored;
  // The interface starts in English; browser language never overrides that default.
  return 'en';
}

function storedLanguage(): AppLanguage | undefined {
  if (typeof localStorage === 'undefined') return undefined;
  try {
    const preferences = JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? '{}') as { language?: unknown };
    return preferences.language === 'vi' || preferences.language === 'en' ? preferences.language : undefined;
  } catch { return undefined; }
}

let language: AppLanguage = resolveAppLanguage(undefined, storedLanguage());

export function getAppLanguage() { return language; }
export function appLocale() { return language === 'vi' ? 'vi-VN' : 'en-US'; }
export function hasStoredLanguagePreference() { return storedLanguage() !== undefined; }

export function tr(source: string, params?: TranslateParams) {
  const translated = language === 'vi' ? vi[source] ?? source : source;
  return interpolate(translated, params);
}

export function formatAppNumber(value: number) { return new Intl.NumberFormat(appLocale()).format(value); }

export function setAppLanguage(next: AppLanguage, persist = true) {
  if (next !== 'en' && next !== 'vi') next = 'en';
  const changed = language !== next;
  language = next;
  if (typeof document !== 'undefined') document.documentElement.lang = next;
  if (persist && typeof localStorage !== 'undefined') {
    try {
      const current = JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? '{}') as Record<string, unknown>;
      localStorage.setItem(PREFERENCES_KEY, JSON.stringify({ ...current, language: next }));
    } catch { /* storage can be unavailable */ }
  }
  if (changed) listeners.forEach((listener) => listener());
}

export function useAppLanguage() {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => language,
    () => 'en' as AppLanguage,
  );
}

export function translatedStatus(status: string) { return tr(status.toLowerCase()); }

if (typeof document !== 'undefined') document.documentElement.lang = language;
