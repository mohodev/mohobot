// Per-user chat preferences in localStorage.
//
// New key `moa.chat.preferences`; the legacy `astrbot.chat.preferences`
// record (same shape) is read for migration and mirrored on write during
// the parallel-run phase so the old dashboard keeps sharing drafts, model
// selection and transport mode. Remove the mirror at switch-over.
// Storage failures must never break chat.

export const CHAT_PREFERENCES_KEY = 'moa.chat.preferences';
export const LEGACY_CHAT_PREFERENCES_KEY = 'astrbot.chat.preferences';

export interface ProviderSelection {
  providerId: string;
  modelName: string;
}

export interface ChatPreferences {
  global: {
    provider?: ProviderSelection;
    configId?: string;
    transportMode?: string;
    sttProvider?: string;
    expandedProjectIds?: string[];
    projectsExpanded?: boolean;
    sessionsExpanded?: boolean;
    draft?: string;
    enableStreaming?: boolean;
    enableReasoning?: boolean;
    sendShortcut?: 'enter' | 'shift_enter';
  };
  sessions: Record<
    string,
    { provider?: ProviderSelection; draft?: string }
  >;
}

type Root = { version: number; users: Record<string, ChatPreferences> };

function username(storage: Storage): string {
  try {
    const fromSession = globalThis.sessionStorage
      ?.getItem('moho-admin-user')
      ?.trim();
    if (fromSession) return fromSession;
  } catch {
    // fall through
  }
  return storage.getItem('user')?.trim() || 'guest';
}

function parseRoot(raw: string | null): Root {
  try {
    const parsed = JSON.parse(raw || 'null');
    if (
      parsed?.version === 1 &&
      parsed.users &&
      typeof parsed.users === 'object' &&
      !Array.isArray(parsed.users)
    ) {
      return parsed as Root;
    }
  } catch {
    // malformed record: start fresh
  }
  return { version: 1, users: {} };
}

function validPreferences(value: unknown): value is ChatPreferences {
  if (!value || typeof value !== 'object') return false;
  const prefs = value as ChatPreferences;
  return (
    !!prefs.global &&
    typeof prefs.global === 'object' &&
    !Array.isArray(prefs.global) &&
    !!prefs.sessions &&
    typeof prefs.sessions === 'object' &&
    !Array.isArray(prefs.sessions)
  );
}

export function chatPreferences(
  update?: (preferences: ChatPreferences) => void,
  storage?: Storage,
): ChatPreferences {
  let preferences: ChatPreferences = { global: {}, sessions: {} };
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) {
      update?.(preferences);
      return preferences;
    }
    const user = username(target);
    // New key wins; fall back to the legacy record for migration.
    let root = parseRoot(target.getItem(CHAT_PREFERENCES_KEY));
    if (!validPreferences(root.users[user])) {
      const legacy = parseRoot(target.getItem(LEGACY_CHAT_PREFERENCES_KEY));
      if (validPreferences(legacy.users[user])) root = legacy;
    }
    if (validPreferences(root.users[user])) preferences = root.users[user];
    // Session ids/usernames are object keys — keep them off the prototype.
    preferences.sessions = Object.assign(
      Object.create(null),
      preferences.sessions,
    );
    for (const [id, value] of Object.entries(preferences.sessions)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        delete preferences.sessions[id];
      }
    }
    root.users = Object.assign(Object.create(null), root.users);
    root.users[user] = preferences;

    // One-time migration of pre-consolidation legacy keys.
    const migrated: string[] = [];
    if (user !== 'guest') {
      const globalKeys = {
        'chat.selectedConfigId': 'configId',
        'chat.transportMode': 'transportMode',
        'chat.sttProvider': 'sttProvider',
      } as const;
      for (const [key, field] of Object.entries(globalKeys)) {
        const value = target.getItem(key);
        if (value !== null) {
          preferences.global[field] ??= value;
          migrated.push(key);
        }
      }
      const providerId = target.getItem('selectedProvider');
      const modelName = target.getItem('selectedProviderModel');
      if (providerId !== null || modelName !== null) {
        if (providerId) {
          preferences.global.provider ??= {
            providerId,
            modelName: modelName || '',
          };
        }
        migrated.push('selectedProvider', 'selectedProviderModel');
      }
      for (let index = 0; index < target.length; index++) {
        const key = target.key(index) || '';
        if (key.startsWith('chat.sessionProvider.')) {
          const id = key.slice('chat.sessionProvider.'.length);
          try {
            const value = JSON.parse(target.getItem(key) || 'null');
            if (id && typeof value?.providerId === 'string' && value.providerId) {
              const session = (preferences.sessions[id] ||= {});
              session.provider ??= {
                providerId: value.providerId,
                modelName:
                  typeof value.modelName === 'string' ? value.modelName : '',
              };
            }
          } catch {
            // ignore invalid legacy selection
          }
          migrated.push(key);
        } else if (key.startsWith('astrbot.chat.draft.')) {
          const id = key.slice('astrbot.chat.draft.'.length);
          if (id === 'new') preferences.global.draft ??= target.getItem(key) || '';
          else if (id) {
            (preferences.sessions[id] ||= {}).draft ??=
              target.getItem(key) || '';
          }
          migrated.push(key);
        }
      }
    }

    update?.(preferences);
    if (user !== 'guest' && (update || migrated.length)) {
      const serialized = JSON.stringify(root);
      target.setItem(CHAT_PREFERENCES_KEY, serialized);
      // Parallel-run mirror for the old dashboard; drop at switch-over.
      target.setItem(LEGACY_CHAT_PREFERENCES_KEY, serialized);
      for (const key of migrated) target.removeItem(key);
    }
  } catch {
    // Private mode / quota: chat still works without persistence.
  }
  return preferences;
}

export function readChatDraft(sessionId: string): string {
  const preferences = chatPreferences();
  const draft = sessionId
    ? preferences.sessions[sessionId]?.draft
    : preferences.global.draft;
  return typeof draft === 'string' ? draft : '';
}

export function writeChatDraft(sessionId: string, draft: string): void {
  chatPreferences((preferences) => {
    const scope = sessionId
      ? (preferences.sessions[sessionId] ||= {})
      : preferences.global;
    if (draft) scope.draft = draft;
    else delete scope.draft;
  });
}
