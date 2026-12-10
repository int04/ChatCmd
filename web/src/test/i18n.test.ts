import { afterEach, describe, expect, it } from 'vitest';

import { resolveAppLanguage, setAppLanguage, tr } from '../i18n';

describe('app language resolution', () => {
  afterEach(() => setAppLanguage('en', false));

  it('resolves Russian, Vietnamese, and English browser locales', () => {
    expect(resolveAppLanguage('ru-RU')).toBe('ru');
    expect(resolveAppLanguage('ru')).toBe('ru');
    expect(resolveAppLanguage('vi-VN')).toBe('vi');
    expect(resolveAppLanguage('en-US')).toBe('en');
  });

  it('falls back to Russian for every unsupported browser locale', () => {
    expect(resolveAppLanguage('fr-FR')).toBe('ru');
    expect(resolveAppLanguage('ja-JP')).toBe('ru');
    expect(resolveAppLanguage('')).toBe('ru');
  });

  it('lets a saved user choice override the browser locale', () => {
    expect(resolveAppLanguage('en-US', 'vi')).toBe('vi');
    expect(resolveAppLanguage('vi-VN', 'en')).toBe('en');
    expect(resolveAppLanguage('en-US', 'ru')).toBe('ru');
  });

  it('switches translated UI text at runtime', () => {
    setAppLanguage('vi', false);
    expect(tr('Settings')).toBe('Cài đặt');
    setAppLanguage('ru', false);
    expect(tr('Settings')).toBe('Настройки');
    setAppLanguage('en', false);
    expect(tr('Settings')).toBe('Settings');
  });
});
