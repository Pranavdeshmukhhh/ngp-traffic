(function () {
  'use strict';

  /**
   * Fetch JSON from a same-origin API endpoint, throwing an Error on HTTP failures.
   * @template T
   * @param {string} url
   * @param {AbortSignal} [signal]
   * @returns {Promise<T>}
   */
  async function requestJson(url, signal) {
    const res = await fetch(url, signal ? { signal } : undefined);
    const data = /** @type {T & { error?: string }} */ (await res.json());
    if (!res.ok) {
      throw new Error(data && data.error ? String(data.error) : `HTTP ${res.status}`);
    }
    return data;
  }

  /**
   * @param {AbortSignal} [signal]
   * @returns {Promise<NgpCitiesCatalog>}
   */
  function fetchCities(signal) {
    return requestJson('/api/cities', signal);
  }

  /**
   * @param {string} cityId
   * @param {AbortSignal} [signal]
   * @returns {Promise<NgpCityDetail>}
   */
  function fetchCityDetail(cityId, signal) {
    return requestJson(`/api/cities/${encodeURIComponent(cityId)}`, signal);
  }

  /**
   * @param {string} cityId
   * @param {AbortSignal} [signal]
   * @returns {Promise<NgpTrafficState>}
   */
  function fetchState(cityId, signal) {
    return requestJson(`/api/state?city=${encodeURIComponent(cityId)}`, signal);
  }

  /**
   * @param {string} cityId
   * @param {string} query
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ city?: string, results?: NgpPlaceResult[] }>}
   */
  function searchPlaces(cityId, query, signal) {
    const params = new URLSearchParams({ q: query, city: cityId });
    return requestJson(`/api/search?${params.toString()}`, signal);
  }

  /**
   * @param {string} cityId
   * @param {NgpPlaceResult} origin
   * @param {NgpPlaceResult} dest
   * @param {AbortSignal} [signal]
   * @returns {Promise<NgpRouteComparison>}
   */
  function fetchRoute(cityId, origin, dest, signal) {
    const params = new URLSearchParams({
      fromLat: String(origin.lat),
      fromLng: String(origin.lng),
      toLat: String(dest.lat),
      toLng: String(dest.lng),
      city: cityId
    });
    return requestJson(`/api/route?${params.toString()}`, signal);
  }

  /**
   * Request a 5/10/15-min STGNN congestion forecast via the same-origin proxy.
   * @param {string} cityId
   * @param {5 | 10 | 15} [horizonMin]
   * @param {AbortSignal} [signal]
   * @returns {Promise<NgpForecastResponse>}
   */
  async function fetchForecast(cityId, horizonMin = 15, signal) {
    const params = new URLSearchParams({
      horizon: String(horizonMin),
      city: cityId
    });
    const res = await fetch(`/api/forecast?${params.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal
    });
    const data = /** @type {NgpForecastResponse & { error?: string }} */ (
      await res.json().catch(() => ({}))
    );
    if (!res.ok) {
      throw new Error(data && data.error ? String(data.error) : `HTTP ${res.status}`);
    }
    return data;
  }

  window.NGP_API = {
    fetchCities,
    fetchCityDetail,
    fetchState,
    searchPlaces,
    fetchRoute,
    fetchForecast
  };
})();
