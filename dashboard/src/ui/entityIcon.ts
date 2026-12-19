import type { IconName } from './icons';

// Knowledge bases and chat projects store a user-picked "emoji" string.
// Display maps known emoji (and stored IconNames) to Material Symbols
// Rounded glyphs so entity icons match the Android-style icon set;
// unknown free-text falls back instead of rendering raw emoji.
const EMOJI_TO_ICON: Record<string, IconName> = {
  '📚': 'book',
  '📖': 'book',
  '🧠': 'brain',
  '🗂️': 'archive',
  '🗂': 'archive',
  '📝': 'pencil',
  '🔬': 'science',
  '💡': 'lightbulb',
  '🌐': 'globe',
  '🎵': 'music',
  '🏠': 'home',
  '⚙️': 'settings',
  '⚙': 'settings',
  '❤️': 'heart',
  '❤': 'heart',
  '📁': 'folder',
  '⭐': 'star',
  '🔔': 'notifications',
};

export const ENTITY_ICON_CHOICES: IconName[] = [
  'book',
  'brain',
  'archive',
  'pencil',
  'science',
  'lightbulb',
  'globe',
  'music',
  'home',
  'settings',
  'heart',
  'folder',
];

export function entityIcon(value: string | null | undefined, fallback: IconName): IconName {
  if (!value) return fallback;
  if (value in EMOJI_TO_ICON) return EMOJI_TO_ICON[value];
  if (ENTITY_ICON_CHOICES.includes(value as IconName)) return value as IconName;
  return fallback;
}
