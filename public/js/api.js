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

  window.NGP_API = {
    fetchCities,
    fetchCityDetail,
    fetchState,
    searchPlaces,
    fetchRoute
  };
})();
