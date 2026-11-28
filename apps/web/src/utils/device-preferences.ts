/** Device-only UI: each codec constructs a fresh allowlisted value. No account
 * setting, identifier or arbitrary JSON can be persisted through this module. */
const keys = {
  railCollapsed: 'wangke:rail-collapsed',
  botPanelOpen: 'bot-panel-open',
  assistantPosition: 'wangke-study-assistant-position',
  assistantSize: 'wangke-study-assistant-size',
} as const;

function load(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function save(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* Layout still works with storage blocked. */ }
}

export function readDeviceToggle(key: 'railCollapsed' | 'botPanelOpen') {
  return load(keys[key]) === '1';
}

export function writeDeviceToggle(key: 'railCollapsed' | 'botPanelOpen', value: boolean) {
  save(keys[key], value === true ? '1' : '0');
}

function pair(value: unknown, first: string, second: string): [number, number] | undefined {
  if (!value || typeof value !== 'object') return;
  const x = Object.getOwnPropertyDescriptor(value, first)?.value;
  const y = Object.getOwnPropertyDescriptor(value, second)?.value;
  if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) return [x, y];
}

function parse(key: string): object | null {
  const raw = load(key);
  if (!raw || raw.length > 160) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function position(value: object | null) {
  const coordinates = pair(value, 'right', 'bottom');
  return coordinates ? { right: clamp(coordinates[0], 0, 1), bottom: clamp(coordinates[1], 0, 1) } : undefined;
}

function size(value: object | null) {
  const dimensions = pair(value, 'width', 'height');
  return dimensions ? { width: clamp(dimensions[0], 320, 8192), height: clamp(dimensions[1], 300, 8192) } : undefined;
}

export function readAssistantPosition() { return position(parse(keys.assistantPosition)); }
export function readAssistantSize() { return size(parse(keys.assistantSize)); }
export function writeAssistantPosition(value: { right: number; bottom: number }) {
  const decoded = position(value);
  if (decoded) save(keys.assistantPosition, JSON.stringify(decoded));
}
export function writeAssistantSize(value: { width: number; height: number }) {
  const decoded = size(value);
  if (decoded) save(keys.assistantSize, JSON.stringify(decoded));
}
