(function () {
  'use strict';

  /**
   * Manage per-input autocomplete debounce/abort/sequence guards and live dual-route
   * calculation without stale async overwrites.
   * @param {{
   *   map: LeafletMap,
   *   routeLayerGroup: LeafletLayerGroup,
   *   getActiveCityId: () => string,
   *   api: NgpApiClient,
   *   render: NgpRenderModule,
   *   dom: NgpRouteSummaryDom & {
   *     originInput: HTMLInputElement,
   *     destInput: HTMLInputElement,
   *     originDropdown: HTMLElement,
   *     destDropdown: HTMLElement,
   *     clearRouteBtn: HTMLElement,
   *     routeStatus: HTMLElement
   *   }
   * }} deps
   * @returns {NgpSearchRouteController}
   */
  function createSearchRouteController({
    map,
    routeLayerGroup,
    getActiveCityId,
    api,
    render,
    dom
  }) {
    /** @type {NgpRouteState} */
    const routeState = {
      origin: null,
      destination: null,
      activeRouteType: 'fastest',
      routes: null,
      fastestLine: null,
      shortestLine: null
    };

    /** @type {Record<'origin' | 'destination', ReturnType<typeof setTimeout> | null>} */
    const searchTimers = { origin: null, destination: null };
    /** @type {Record<'origin' | 'destination', AbortController | null>} */
    const searchControllers = { origin: null, destination: null };
    const searchSeq = { origin: 0, destination: 0 };

    /** @type {AbortController | null} */
    let routeAbortController = null;
    let routeSeq = 0;

    /** @param {'origin' | 'destination'} role */
    function cancelPlaceSearch(role) {
      const existingTimer = searchTimers[role];
      if (existingTimer !== null) {
        clearTimeout(existingTimer);
        searchTimers[role] = null;
      }
      searchSeq[role] += 1;
      const controller = searchControllers[role];
      if (controller) {
        controller.abort();
        searchControllers[role] = null;
      }
    }

    /**
     * @param {'origin' | 'destination'} role
     * @param {string} query
     * @param {HTMLInputElement} inputEl
     * @param {HTMLElement} dropdownEl
     * @param {(place: NgpPlaceResult) => void} onSelect
     */
    async function runPlaceSearch(role, query, inputEl, dropdownEl, onSelect) {
      const trimmed = query.trim();
      if (trimmed.length < 2) {
        cancelPlaceSearch(role);
        dropdownEl.classList.add('hidden');
        dropdownEl.replaceChildren();
        return;
      }

      const prevController = searchControllers[role];
      if (prevController) {
        prevController.abort();
      }
      const controller = new AbortController();
      searchControllers[role] = controller;
      const reqSeq = ++searchSeq[role];

      try {
        const data = await api.searchPlaces(getActiveCityId(), trimmed, controller.signal);
        if (reqSeq !== searchSeq[role] || inputEl.value.trim() !== trimmed) {
          return;
        }

        const items = Array.isArray(data.results) ? data.results : [];
        render.renderAutocompleteDropdown(dropdownEl, items, (item) => {
          cancelPlaceSearch(role);
          dropdownEl.classList.add('hidden');
          onSelect(item);
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (reqSeq !== searchSeq[role]) return;
        dropdownEl.classList.add('hidden');
      } finally {
        if (searchControllers[role] === controller) {
          searchControllers[role] = null;
        }
      }
    }

    function drawEndpointMarkers() {
      routeLayerGroup.clearLayers();
      routeState.fastestLine = null;
      routeState.shortestLine = null;

      if (routeState.origin) {
        const origin = routeState.origin;
        L.circleMarker([origin.lat, origin.lng], {
          radius: 6,
          color: '#FFFFFF',
          weight: 2,
          fillColor: '#10B981',
          fillOpacity: 1
        })
          .bindPopup(() => render.buildPopupEl('Origin', [origin.name]))
          .addTo(routeLayerGroup);
      }

      if (routeState.destination) {
        const destination = routeState.destination;
        L.circleMarker([destination.lat, destination.lng], {
          radius: 6,
          color: '#FFFFFF',
          weight: 2,
          fillColor: '#2563EB',
          fillOpacity: 1
        })
          .bindPopup(() => render.buildPopupEl('Destination', [destination.name]))
          .addTo(routeLayerGroup);
      }
    }

    function applyRouteHighlight() {
      const active = routeState.activeRouteType;
      dom.cardFastest.classList.toggle('active', active === 'fastest');
      dom.cardShortest.classList.toggle('active', active === 'shortest');

      if (routeState.fastestLine) {
        routeState.fastestLine.setStyle({
          opacity: active === 'fastest' ? 0.95 : 0.35,
          weight: active === 'fastest' ? 5 : 4
        });
        if (active === 'fastest') routeState.fastestLine.bringToFront();
      }

      if (routeState.shortestLine) {
        routeState.shortestLine.setStyle({
          opacity: active === 'shortest' ? 0.95 : 0.4,
          weight: active === 'shortest' ? 5 : 4
        });
        if (active === 'shortest') routeState.shortestLine.bringToFront();
      }
    }

    /** @param {NgpRouteComparison} routes */
    function renderRoutes(routes) {
      drawEndpointMarkers();
      routeState.routes = routes;

      const shortestCoords = routes.shortest.coordinates;
      const fastestCoords = routes.fastest.coordinates;

      routeState.shortestLine = L.polyline(shortestCoords, {
        color: '#64748B',
        weight: 4,
        opacity: 0.45,
        dashArray: '6, 8'
      }).addTo(routeLayerGroup);

      routeState.fastestLine = L.polyline(fastestCoords, {
        color: '#2563EB',
        weight: 5,
        opacity: 0.95
      }).addTo(routeLayerGroup);

      routeState.fastestLine.on('click', () => {
        routeState.activeRouteType = 'fastest';
        applyRouteHighlight();
      });
      routeState.shortestLine.on('click', () => {
        routeState.activeRouteType = 'shortest';
        applyRouteHighlight();
      });

      render.renderRouteSummary(dom, routes);
      routeState.activeRouteType = 'fastest';
      applyRouteHighlight();

      const bounds = L.latLngBounds([...fastestCoords, ...shortestCoords]);
      if (bounds.isValid()) {
        map.fitBounds(bounds, { padding: [70, 70] });
      }
    }

    async function calculateRoute() {
      if (routeAbortController) {
        routeAbortController.abort();
        routeAbortController = null;
      }

      if (!routeState.origin || !routeState.destination) {
        routeSeq += 1;
        drawEndpointMarkers();
        return;
      }

      const originSnap = routeState.origin;
      const destSnap = routeState.destination;
      const reqSeq = ++routeSeq;
      const controller = new AbortController();
      routeAbortController = controller;

      dom.clearRouteBtn.classList.remove('hidden');
      render.setRouteMessage(dom.routeStatus, 'Calculating live routes...', false);

      try {
        const data = await api.fetchRoute(
          getActiveCityId(),
          originSnap,
          destSnap,
          controller.signal
        );
        if (
          reqSeq !== routeSeq ||
          routeState.origin !== originSnap ||
          routeState.destination !== destSnap
        ) {
          return;
        }

        render.setRouteMessage(dom.routeStatus, '', false);
        renderRoutes(data);
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (reqSeq !== routeSeq) return;
        const msg =
          err instanceof Error && err.message && !err.message.startsWith('HTTP ')
            ? err.message
            : 'Unable to reach routing service';
        render.setRouteMessage(dom.routeStatus, msg, true);
        dom.routeCards.classList.add('hidden');
      } finally {
        if (routeAbortController === controller) {
          routeAbortController = null;
        }
      }
    }

    /**
     * @param {'origin' | 'destination'} role
     * @param {NgpPlaceResult} place
     */
    function setEndpoint(role, place) {
      if (role === 'origin') {
        routeState.origin = place;
        dom.originInput.value = place.name;
      } else {
        routeState.destination = place;
        dom.destInput.value = place.name;
      }
      dom.clearRouteBtn.classList.remove('hidden');
      calculateRoute();
    }

    /** @param {NgpPlaceResult} place */
    function handleQuickChipSelect(place) {
      if (!routeState.origin && !dom.originInput.value.trim()) {
        setEndpoint('origin', place);
      } else {
        setEndpoint('destination', place);
      }
    }

    function swapEndpoints() {
      const prevOrigin = routeState.origin;
      const prevDest = routeState.destination;
      routeState.origin = prevDest;
      routeState.destination = prevOrigin;
      dom.originInput.value = routeState.origin ? routeState.origin.name : '';
      dom.destInput.value = routeState.destination ? routeState.destination.name : '';
      calculateRoute();
    }

    function clearRoute() {
      cancelPlaceSearch('origin');
      cancelPlaceSearch('destination');
      if (routeAbortController) {
        routeAbortController.abort();
        routeAbortController = null;
      }
      routeSeq += 1;
      routeState.origin = null;
      routeState.destination = null;
      routeState.routes = null;
      dom.originInput.value = '';
      dom.destInput.value = '';
      routeLayerGroup.clearLayers();
      dom.routeCards.classList.add('hidden');
      dom.clearRouteBtn.classList.add('hidden');
      render.setRouteMessage(dom.routeStatus, '', false);
    }

    /**
     * @param {HTMLInputElement} inputEl
     * @param {HTMLElement} dropdownEl
     * @param {'origin' | 'destination'} role
     */
    function wireSearchInput(inputEl, dropdownEl, role) {
      inputEl.addEventListener('input', () => {
        cancelPlaceSearch(role);
        const val = inputEl.value;
        if (role === 'origin') routeState.origin = null;
        else routeState.destination = null;

        searchTimers[role] = setTimeout(() => {
          runPlaceSearch(role, val, inputEl, dropdownEl, (place) => {
            setEndpoint(role, place);
          });
        }, 260);
      });
    }

    wireSearchInput(dom.originInput, dom.originDropdown, 'origin');
    wireSearchInput(dom.destInput, dom.destDropdown, 'destination');

    return {
      routeState,
      cancelPlaceSearch,
      setEndpoint,
      handleQuickChipSelect,
      calculateRoute,
      swapEndpoints,
      clearRoute,
      applyRouteHighlight
    };
  }

  window.NGP_SEARCH_ROUTE = {
    createSearchRouteController
  };
})();
