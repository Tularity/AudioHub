// The mode A choices a user makes per peer -- source, capture backend and audio
// bridge -- kept in localStorage so they survive an app restart. The daemon has
// no setting for them: they only become parameters of the next `session.open`.

const KEY = 'audiohub.ui.sharePrefs';

export interface SharePrefs {
  bridgePref: Record<string, string>;
  spkSourcePref: Record<string, string>;
  spkBackendPref: Record<string, string>;
}

const FIELDS = ['bridgePref', 'spkSourcePref', 'spkBackendPref'] as const;

/** Whatever is not a fingerprint -> string map is dropped; the rest still loads. */
function stringMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

export function loadSharePrefs(): SharePrefs {
  let raw: Partial<Record<keyof SharePrefs, unknown>> = {};
  try { raw = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { /* ignore */ }
  return {
    bridgePref: stringMap(raw.bridgePref),
    spkSourcePref: stringMap(raw.spkSourcePref),
    spkBackendPref: stringMap(raw.spkBackendPref),
  };
}

export function sharePrefsChanged(a: SharePrefs, b: SharePrefs): boolean {
  return FIELDS.some((field) => a[field] !== b[field]);
}

export function saveSharePrefs({ bridgePref, spkSourcePref, spkBackendPref }: SharePrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ bridgePref, spkSourcePref, spkBackendPref }));
  } catch { /* ignore */ }
}
