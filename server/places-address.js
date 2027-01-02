import {winorderPlaceId} from '../shared/winorder-fields.js';
import {berlinDate} from '../shared/daily-stats.js';

const OPEN_STATUSES = new Set(['available', 'review', 'open']);
const PLACE_ID = /^[A-Za-z0-9_-]{10,255}$/;

const componentText = (components, type) => {
  const hit = (components || []).find(item => Array.isArray(item?.types) && item.types.includes(type));
  const value = hit?.longText || hit?.shortText || hit?.long_name || hit?.short_name || '';
  return typeof value === 'string' ? value.trim() : '';
};

export function addressFromPlaceDetails(details) {
  const components = Array.isArray(details?.addressComponents) ? details.addressComponents : [];
  const route = componentText(components, 'route');
  const house = componentText(components, 'street_number');
  const postalCode = componentText(components, 'postal_code');
  const city = componentText(components, 'locality') || componentText(components, 'postal_town') || componentText(components, 'sublocality');
  const address = [route, house].filter(Boolean).join(' ');
  const latitude = details?.location?.latitude;
  const longitude = details?.location?.longitude;
  if (!address || !/^\d{5}$/.test(postalCode) || !city) return null;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  return {address, postalCode, city, latitude, longitude};
}

function zoneFee(state, postalCode, date) {
  if (!postalCode) return 0;
  const zone = (state.zones || []).find(item => item.postalCode === postalCode);
  if (!zone) return 0;
  const history = [...(zone.feeHistory || [])].filter(item => item.effectiveDate <= date).sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate));
  return history[0]?.fee ?? zone.fee ?? 0;
}

function stillUnresolved(order) {
  if (!order || !OPEN_STATUSES.has(order.status) || order.reviewedAt || order.placesLookupAt) return false;
  return !!winorderPlaceId(order.address);
}

export function createPlacesResolver({
  getKey = () => process.env.GOOGLE_PLACES_API_KEY || '',
  request = fetch,
  timeoutMs = 5000,
  retryDelayMs = 200,
  backfillGapMs = 250,
  isStopped = () => false,
} = {}) {
  const cache = new Map();
  let chain = Promise.resolve();
  let idle = Promise.resolve();

  const key = () => {
    const value = getKey();
    return typeof value === 'string' ? value.trim() : '';
  };

  async function fetchDetails(placeId, apiKey) {
    const url = 'https://places.googleapis.com/v1/places/' + encodeURIComponent(placeId) + '?languageCode=de';
    const response = await request(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'formattedAddress,addressComponents,location',
      },
    });
    if (!response?.ok) {
      await response?.body?.cancel?.();
      throw new Error('places lookup failed');
    }
    return response.json();
  }

  async function lookup(placeId) {
    if (cache.has(placeId)) return cache.get(placeId);
    const apiKey = key();
    if (!apiKey || !PLACE_ID.test(placeId)) return null;
    let details = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        details = await fetchDetails(placeId, apiKey);
        break;
      } catch {
        details = null;
        if (attempt === 0 && retryDelayMs) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      }
    }
    const address = details ? addressFromPlaceDetails(details) : null;
    if (address) cache.set(placeId, address);
    return address;
  }

  function enqueue(task) {
    const run = chain.then(task, task);
    chain = run.then(() => {}, () => {});
    idle = chain;
    return run;
  }

  async function resolveOrder(store, orderId, {markAttempt = true} = {}) {
    const apiKey = key();
    if (!apiKey || isStopped()) return false;
    const current = store.read().orders.find(order => order.id === orderId);
    if (!stillUnresolved(current)) return false;
    const placeId = winorderPlaceId(current.address);
    const resolved = await lookup(placeId);
    if (isStopped()) return false;
    let changed = false;
    await store.transact(state => {
      const order = state.orders.find(item => item.id === orderId);
      if (!order || !OPEN_STATUSES.has(order.status)) return;
      if (order.reviewedAt || !winorderPlaceId(order.address)) return;
      if (markAttempt) order.placesLookupAt = new Date().toISOString();
      order.placesId = placeId;
      if (!resolved) return;
      order.address = resolved.address;
      order.postalCode = resolved.postalCode;
      order.city = resolved.city;
      order.latitude = resolved.latitude;
      order.longitude = resolved.longitude;
      order.reviewIssues = (order.reviewIssues || []).filter(issue => issue !== 'Lieferadresse ergänzen');
      if (order.employeeId) order.deliveryFee = zoneFee(state, order.postalCode, berlinDate(order.claimedAt || new Date().toISOString()));
      changed = true;
    });
    return changed;
  }

  function scheduleOrders(store, orderIds, onUpdated) {
    if (!key() || !orderIds.length) return idle;
    return enqueue(async () => {
      let updated = false;
      for (const id of orderIds) {
        if (isStopped()) break;
        if (await resolveOrder(store, id)) updated = true;
      }
      if (updated && !isStopped()) onUpdated?.();
    });
  }

  function scheduleImport(store, externalKeys, onUpdated) {
    if (!key() || !externalKeys.length) return idle;
    const ids = store.read().orders
      .filter(order => order.source === 'winorder' && externalKeys.includes(order.externalKey) && stillUnresolved(order))
      .map(order => order.id);
    return scheduleOrders(store, ids, onUpdated);
  }

  function scheduleBackfill(store, onUpdated) {
    if (!key()) return idle;
    return enqueue(async () => {
      const ids = store.read().orders.filter(stillUnresolved).map(order => order.id);
      let updated = false;
      for (const id of ids) {
        if (isStopped()) break;
        if (await resolveOrder(store, id)) updated = true;
        if (backfillGapMs) await new Promise(resolve => setTimeout(resolve, backfillGapMs));
      }
      if (updated && !isStopped()) onUpdated?.();
    });
  }

  return {
    scheduleImport,
    scheduleBackfill,
    wait: () => idle,
    resolveOrder,
  };
}
