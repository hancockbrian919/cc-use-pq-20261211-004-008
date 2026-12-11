// 浏览器本地持久化：货箱详情缓存（离线巷道里依据的版本资料）与
// 通用 JSON 存储。所有写入都做容错，隐私模式或配额受限时不阻断扫码。
const DETAIL_KEY = 'station.detail-cache.v1';
const DETAIL_LIMIT = 24;

function readObject(key) {
  try {
    const raw = localStorage.getItem(key);
    const value = raw ? JSON.parse(raw) : null;
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function writeObject(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function cacheDetail(parcel) {
  if (!parcel || !parcel.id) return;
  const cache = readObject(DETAIL_KEY);
  cache[parcel.id] = { at: Date.now(), parcel };
  const ids = Object.keys(cache)
    .sort((left, right) => (cache[right]?.at ?? 0) - (cache[left]?.at ?? 0));
  for (const id of ids.slice(DETAIL_LIMIT)) delete cache[id];
  writeObject(DETAIL_KEY, cache);
}

export function cachedDetail(id) {
  const entry = readObject(DETAIL_KEY)[id];
  return entry?.parcel ?? null;
}
