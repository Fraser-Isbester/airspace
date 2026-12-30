/** The header's theme button: cycles System, Light, Dark. Shares the 'starlight-theme' key with the sibling docs sites. */
import './theme.css';

export type ThemeChoice = 'system' | 'light' | 'dark';

export const THEME_KEY = 'starlight-theme';
/** Fired on `document` after the choice changes, so the map can recolour. */
export const THEME_EVENT = 'airspace:theme';

const ORDER: readonly ThemeChoice[] = ['system', 'light', 'dark'];

function toChoice(value: string | null | undefined): ThemeChoice {
  return value === 'light' || value === 'dark' ? value : 'system';
}

/** The stored choice; 'system' when nothing is stored or storage is unavailable. */
export function storedChoice(): ThemeChoice {
  try {
    return toChoice(localStorage.getItem(THEME_KEY));
  } catch {
    return 'system';
  }
}

/** The choice the page shows now, from `data-theme` on the root element. */
export function currentChoice(): ThemeChoice {
  return toChoice(document.documentElement.dataset.theme);
}

export function nextChoice(choice: ThemeChoice): ThemeChoice {
  return ORDER[(ORDER.indexOf(choice) + 1) % ORDER.length] ?? 'system';
}

/** Sets or removes `data-theme` and tells listeners. Does not write storage. */
export function applyChoice(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === 'system') delete root.dataset.theme;
  else root.dataset.theme = choice;
  document.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: { choice } }));
}

/** Applies the choice and stores it ('' for system, as Starlight does). */
export function setChoice(choice: ThemeChoice): void {
  try {
    localStorage.setItem(THEME_KEY, choice === 'system' ? '' : choice);
  } catch {
    // Storage can be blocked; the choice still holds for this page.
  }
  applyChoice(choice);
}

function label(button: HTMLElement, choice: ThemeChoice): void {
  button.textContent = `Theme: ${choice}`;
  button.title = `Change theme (next: ${nextChoice(choice)})`;
  button.dataset.choice = choice;
}

/** Wires the button already in index.html. Returns a function that removes the listeners. */
export function initTheme(button: HTMLElement | null = document.getElementById('theme-toggle')): () => void {
  if (!button) return () => {};
  const sync = (): void => label(button, currentChoice());
  const onClick = (): void => setChoice(nextChoice(currentChoice()));
  // A change made in another tab, here or on a sibling site, applies to this page too.
  const onStorage = (e: StorageEvent): void => {
    if (e.key !== null && e.key !== THEME_KEY) return;
    const choice = e.key === null ? 'system' : toChoice(e.newValue);
    if (choice !== currentChoice()) applyChoice(choice);
  };
  button.addEventListener('click', onClick);
  document.addEventListener(THEME_EVENT, sync);
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  sync();
  button.hidden = false;
  return () => {
    button.removeEventListener('click', onClick);
    document.removeEventListener(THEME_EVENT, sync);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}
