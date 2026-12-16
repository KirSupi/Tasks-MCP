import { useSyncExternalStore } from "react";

type Language = "en" | "ru";
const storageKey = "tasks-mcp.language";
const listeners = new Set<() => void>();

function readLanguage(): Language {
  try {
    return localStorage.getItem(storageKey) === "ru" ? "ru" : "en";
  } catch {
    return "en";
  }
}

let current = readLanguage();

export function language(): Language {
  return current;
}

export function locale(): "en-US" | "ru-RU" {
  return current === "ru" ? "ru-RU" : "en-US";
}

export function t(en: string, ru: string): string {
  return current === "ru" ? ru : en;
}

export function setLanguage(value: Language): void {
  if (current === value) return;
  current = value;
  try {
    localStorage.setItem(storageKey, value);
  } catch {
    // The choice still applies for this visit when storage is unavailable.
  }
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useLanguage(): Language {
  return useSyncExternalStore(subscribe, language);
}
