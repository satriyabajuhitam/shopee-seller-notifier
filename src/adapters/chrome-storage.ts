export interface LocalStorageAdapter {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface ChromeStorageLocalArea {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export function createChromeLocalStorageAdapter(
  storageLocal?: ChromeStorageLocalArea,
): LocalStorageAdapter {
  const area = storageLocal ?? chrome.storage.local;

  return {
    async get(key: string): Promise<unknown> {
      const record = await area.get(key);
      return record[key];
    },
    async set(key: string, value: unknown): Promise<void> {
      await area.set({ [key]: value });
    },
    async remove(key: string): Promise<void> {
      await area.remove(key);
    },
  };
}
