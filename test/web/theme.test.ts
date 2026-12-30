import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THEME_EVENT, THEME_KEY, currentChoice, initTheme, nextChoice, setChoice, storedChoice } from '../../web/theme';

function mount(): HTMLButtonElement {
  document.body.innerHTML = '<header id="site-bar"><nav><button type="button" id="theme-toggle" hidden>Theme: system</button></nav></header>';
  return document.getElementById('theme-toggle') as HTMLButtonElement;
}

describe('theme button', () => {
  let stop = (): void => {};
  beforeEach(() => {
    delete document.documentElement.dataset.theme;
    try {
      localStorage.removeItem(THEME_KEY);
    } catch {
      // no storage in this environment
    }
  });
  afterEach(() => stop());

  it('cycles system, light, dark', () => {
    expect(nextChoice('system')).toBe('light');
    expect(nextChoice('light')).toBe('dark');
    expect(nextChoice('dark')).toBe('system');
  });

  it('shows the current choice in its name and is shown once wired', () => {
    document.documentElement.dataset.theme = 'dark';
    const button = mount();
    stop = initTheme(button);
    expect(button.hidden).toBe(false);
    expect(button.textContent).toBe('Theme: dark');
  });

  it('sets data-theme, stores the choice and fires the event on click', () => {
    const button = mount();
    stop = initTheme(button);
    const heard = vi.fn();
    document.addEventListener(THEME_EVENT, heard);
    button.click();
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(storedChoice()).toBe('light');
    expect(button.textContent).toBe('Theme: light');
    button.click();
    expect(currentChoice()).toBe('dark');
    button.click();
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(localStorage.getItem(THEME_KEY)).toBe('');
    expect(button.textContent).toBe('Theme: system');
    expect(heard).toHaveBeenCalledTimes(3);
    document.removeEventListener(THEME_EVENT, heard);
  });

  it('follows a change made in another tab', () => {
    const button = mount();
    stop = initTheme(button);
    window.dispatchEvent(new StorageEvent('storage', { key: THEME_KEY, newValue: 'dark' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(button.textContent).toBe('Theme: dark');
    window.dispatchEvent(new StorageEvent('storage', { key: 'other', newValue: 'light' }));
    expect(currentChoice()).toBe('dark');
    window.dispatchEvent(new StorageEvent('storage', { key: THEME_KEY, newValue: '' }));
    expect(currentChoice()).toBe('system');
  });

  it('still applies the choice when storage throws', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    setChoice('light');
    expect(currentChoice()).toBe('light');
    spy.mockRestore();
  });

  it('does nothing without a button', () => {
    document.body.innerHTML = '';
    expect(() => initTheme()()).not.toThrow();
  });
});
