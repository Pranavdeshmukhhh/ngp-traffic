(function () {
  'use strict';

  /** @type {[number, number]} */
  const DEFAULT_CENTER = [21.1458, 79.0882];
  const BASEMAPS = {
    light: '/tiles/basemap/{z}/{x}/{y}.png?theme=light',
    dark: '/tiles/basemap/{z}/{x}/{y}.png?theme=dark',
    osmFallback: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'
  };

  /**
   * Look up a required DOM element by ID cleanly for strict TypeScript checking.
   * @template {HTMLElement} T
   * @param {string} id
   * @returns {T}
   */
  function requireEl(id) {
    const el = document.getElementById(id);
    if (!el) {
      throw new Error(`Missing required DOM element #${id}`);
    }
    return /** @type {T} */ (el);
  }

  let activeCityId = 'nagpur';
  let activeCityName = 'Nagpur';
  let cityResolved = false;

  const map = L.map('map', {
    center: DEFAULT_CENTER,
    zoom: 13,
    zoomControl: false
  });
  L.control.zoom({ position: 'bottomright' }).addTo(map);

  const savedTheme = localStorage.getItem('ngp_theme') === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', savedTheme);

  let tileVersion = Date.now();
  let lastTileRefreshMs = tileVersion;

  /**
   * @param {string} theme
   * @param {number} version
   * @returns {string}
   */
  function buildTrafficTileUrl(theme, version) {
    return `/tiles/traffic/{z}/{x}/{y}.png?theme=${encodeURIComponent(theme)}&v=${version}&city=${encodeURIComponent(activeCityId)}`;
  }

  let usingOsmFallback = false;
  /** @type {(() => void) | null} */
  let detachBaseLayerListener = null;
  /** @type {LeafletTileLayer | null} */
  let baseLayer = null;

  /**
   * @param {string} theme
   * @param {boolean} forceOsmFallback
   * @returns {{ layer: LeafletTileLayer, detach: (() => void) | null }}
   */
  function createBaseLayer(theme, forceOsmFallback) {
    usingOsmFallback = Boolean(forceOsmFallback);
    if (usingOsmFallback) {
      return {
        layer: L.tileLayer(BASEMAPS.osmFallback, {
          attribution:
            '&copy; OpenStreetMap contributors &middot; Weather: Open-Meteo (CC BY 4.0)',
          className: theme === 'dark' ? 'basemap-osm-dark' : 'basemap-osm-light',
          maxZoom: 19
        }),
        detach: null
      };
    }

    const baseTileUrl = `${theme === 'dark' ? BASEMAPS.dark : BASEMAPS.light}&city=${encodeURIComponent(activeCityId)}`;
    const layer = L.tileLayer(baseTileUrl, {
      attribution:
        '&copy; TomTom &copy; OpenStreetMap contributors &middot; Weather: Open-Meteo (CC BY 4.0)',
      className: 'basemap-tiles',
      maxZoom: 19
    });
    const tracker = NGP_TILE_FALLBACK.createTileErrorTracker({
      threshold: NGP_TILE_FALLBACK.DEFAULT_TILE_FALLBACK_THRESHOLD,
      windowMs: NGP_TILE_FALLBACK.DEFAULT_TILE_FALLBACK_WINDOW_MS
    });

    function onTileError() {
      if (usingOsmFallback || layer !== baseLayer) {
        layer.off('tileerror', onTileError);
        return;
      }
      if (tracker.recordError()) {
        layer.off('tileerror', onTileError);
        const activeTheme = document.documentElement.getAttribute('data-theme') || 'light';
        setBaseLayer(activeTheme, true);
      }
    }

    layer.on('tileerror', onTileError);
    return {
      layer,
      detach: () => layer.off('tileerror', onTileError)
    };
  }

  /**
   * @param {string} theme
   * @param {boolean} forceOsmFallback
   */
  function setBaseLayer(theme, forceOsmFallback) {
    if (detachBaseLayerListener) {
      detachBaseLayerListener();
      detachBaseLayerListener = null;
    }
    if (baseLayer) {
      map.removeLayer(baseLayer);
    }
    const created = createBaseLayer(theme, forceOsmFallback);
    baseLayer = created.layer.addTo(map);
    detachBaseLayerListener = created.detach;
    baseLayer.bringToBack();
  }

  const trafficFlowLayer = L.tileLayer(buildTrafficTileUrl(savedTheme, tileVersion), {
    maxZoom: 19,
    opacity: 0.9
  }).addTo(map);

  const incidentsLayerGroup = L.layerGroup();
  const alertsLayerGroup = L.layerGroup().addTo(map);
  const forecastLayerGroup = L.layerGroup();
  const routeLayerGroup = L.layerGroup().addTo(map);

  /** @type {NgpTrafficState} */
  let latestState = {
    updatedAt: null,
    lastSuccessAt: { flow: null, incidents: null, weather: null },
    stale: false,
    staleSources: [],
    tomtomConfigured: true,
    weather: null,
    junctions: [],
    incidents: [],
    predictions: []
  };

  /** @type {Map<string, LeafletMarker>} */
  const alertMarkersById = new Map();

  // ── DOM References ──
  const statusDom = {
    setupBanner: requireEl('setup-banner'),
    liveIndicator: requireEl('live-indicator'),
    updatedText: requireEl('updated-text'),
    staleBadge: requireEl('stale-badge'),
    sourcesFreshness: requireEl('sources-freshness'),
    weatherSep: requireEl('weather-sep'),
    weatherText: requireEl('weather-text')
  };

  const alertsDom = {
    alertsCount: requireEl('alerts-count'),
    drawerOpenCount: requireEl('drawer-open-count'),
    alertsList: requireEl('alerts-list')
  };

  const themeToggle = requireEl('theme-toggle');
  const iconMoon = requireEl('icon-moon');
  const iconSun = requireEl('icon-sun');

  const layersBtn = requireEl('layers-btn');
  const layersPopover = requireEl('layers-popover');
  const layerFlowCheckbox = /** @type {HTMLInputElement} */ (requireEl('layer-flow'));
  const layerIncidentsCheckbox = /** @type {HTMLInputElement} */ (requireEl('layer-incidents'));
  const layerAlertsCheckbox = /** @type {HTMLInputElement} */ (requireEl('layer-alerts'));
  const layerForecastCheckbox = /** @type {HTMLInputElement} */ (requireEl('layer-forecast'));
  const forecastPill = requireEl('forecast-pill');
  const forecastMetaEl = requireEl('forecast-meta');
  const forecastCloseBtn = requireEl('forecast-close-btn');
  const forecastHorizonBtns = Array.from(
    document.querySelectorAll('.forecast-horizon-btn')
  ).map((el) => /** @type {HTMLButtonElement} */ (el));

  const alertsDrawer = requireEl('alerts-drawer');
  const drawerOpenBtn = requireEl('drawer-open-btn');
  const drawerCloseBtn = requireEl('drawer-close-btn');
  const routeBrandTitle = requireEl('route-brand-title');
  const statusBrandTitle = requireEl('status-brand-title');
  const quickChipsEl = requireEl('quick-chips');
  const mapEl = requireEl('map');

  const originInput = /** @type {HTMLInputElement} */ (requireEl('origin-input'));
  const destInput = /** @type {HTMLInputElement} */ (requireEl('dest-input'));
  const originDropdown = requireEl('origin-dropdown');
  const destDropdown = requireEl('dest-dropdown');
  const swapBtn = requireEl('swap-btn');
  const clearRouteBtn = requireEl('clear-route-btn');
  const routeStatus = requireEl('route-status');
  const routeCards = requireEl('route-cards');
  const cardFastest = requireEl('card-fastest');
  const cardShortest = requireEl('card-shortest');
  const fastestTimeEl = requireEl('fastest-time');
  const fastestMetaEl = requireEl('fastest-meta');
  const shortestTimeEl = requireEl('shortest-time');
  const shortestMetaEl = requireEl('shortest-meta');

  // ── Theme Controls ──
  /** @param {string} theme */
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('ngp_theme', theme);
    iconMoon.classList.toggle('hidden', theme === 'dark');
    iconSun.classList.toggle('hidden', theme !== 'dark');

    setBaseLayer(theme, usingOsmFallback || latestState.tomtomConfigured === false);

    tileVersion = Date.now();
    lastTileRefreshMs = tileVersion;
    trafficFlowLayer.setUrl(buildTrafficTileUrl(theme, tileVersion));
  }

  applyTheme(savedTheme);

  themeToggle.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    applyTheme(current === 'dark' ? 'light' : 'dark');
  });

  // ── Layers Popover ──
  layersBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const expanded = layersPopover.classList.toggle('hidden') === false;
    layersBtn.setAttribute('aria-expanded', String(expanded));
  });

  document.addEventListener('click', (e) => {
    const target = /** @type {Node | null} */ (e.target);
    if (!target) return;
    if (!layersPopover.contains(target) && !layersBtn.contains(target)) {
      layersPopover.classList.add('hidden');
      layersBtn.setAttribute('aria-expanded', 'false');
    }
    if (!originInput.contains(target) && !originDropdown.contains(target)) {
      originDropdown.classList.add('hidden');
    }
    if (!destInput.contains(target) && !destDropdown.contains(target)) {
      destDropdown.classList.add('hidden');
    }
  });

  layerFlowCheckbox.addEventListener('change', () => {
    if (layerFlowCheckbox.checked) {
      trafficFlowLayer.addTo(map);
    } else {
      map.removeLayer(trafficFlowLayer);
    }
  });

  layerIncidentsCheckbox.addEventListener('change', () => {
    if (layerIncidentsCheckbox.checked) {
      incidentsLayerGroup.addTo(map);
    } else {
      map.removeLayer(incidentsLayerGroup);
    }
  });

  layerAlertsCheckbox.addEventListener('change', () => {
    if (layerAlertsCheckbox.checked) {
      alertsLayerGroup.addTo(map);
    } else {
      map.removeLayer(alertsLayerGroup);
    }
  });

  // ── 15-min STGNN Forecast Overlay ──
  /** @type {5 | 10 | 15} */
  let forecastHorizonMin = 15;
  /** @type {AbortController | null} */
  let forecastAbort = null;
  let lastForecastFetchMs = 0;

  /** @param {'clear' | 'moderate' | 'severe'} severity */
  function forecastSeverityColor(severity) {
    if (severity === 'severe') return '#EF4444';
    if (severity === 'moderate') return '#F59E0B';
    return '#10B981';
  }

  /** @param {NgpForecastResponse} data */
  function renderForecastMarkers(data) {
    forecastLayerGroup.clearLayers();
    const provLabel = data.is_live_data ? 'Live Parquet ckpt' : 'Synthetic ckpt';
    const regimeLabel = data.regime === 'peak' ? 'Peak' : 'Off-Peak';
    const covPct = Math.round((Number(data.nominal_coverage) || 0.9) * 100);
    const halfWidth = Number.isFinite(Number(data.interval_half_width_pct))
      ? Number(data.interval_half_width_pct)
      : Number(data.uncertainty_mae_pct);
    const modeNote =
      data.input_mode === 'live_snapshot'
        ? data.bootstrap_seeded
          ? `live (${data.history_steps_observed}/12 steps)`
          : 'live 60m window'
        : 'demo window';

    for (const node of data.nodes) {
      const color = forecastSeverityColor(node.severity);
      const deltaSign = node.delta_pct >= 0 ? `+${node.delta_pct}` : String(node.delta_pct);
      const radius = Math.max(7, Math.min(13, 6 + Math.round(node.predicted_congestion_pct / 12)));
      const marker = L.circleMarker([node.lat, node.lng], {
        radius,
        color,
        weight: 2.2,
        dashArray: '3 3',
        fillColor: color,
        fillOpacity: 0.28
      });
      marker.bindTooltip(
        `${node.name} · +${data.horizon_min}m: ${node.predicted_congestion_pct}% (${deltaSign}%)`,
        { direction: 'top', offset: [0, -8] }
      );
      marker.bindPopup(() =>
        NGP_RENDER.buildPopupEl(`${node.name} (+${data.horizon_min} min Forecast)`, [
          `Predicted: ${node.predicted_congestion_pct}% (${deltaSign}% vs now ${node.current_congestion_pct}%)`,
          `${covPct}% PI [${node.lower_pct}%, ${node.upper_pct}%] · ${regimeLabel} · Confidence: ${node.confidence}`,
          `${data.model} (${provLabel}, ${modeNote}) · ${data.inference_latency_ms} ms`
        ])
      );
      marker.addTo(forecastLayerGroup);
    }

    forecastMetaEl.classList.remove('error');
    forecastMetaEl.textContent = `${provLabel} · ${covPct}% PI ±${halfWidth}% (${regimeLabel}) · ${data.inference_latency_ms} ms`;
  }

  /** @param {5 | 10 | 15} horizon */
  async function refreshForecastOverlay(horizon) {
    if (!layerForecastCheckbox.checked) return;
    if (forecastAbort) {
      forecastAbort.abort();
    }
    const controller = new AbortController();
    forecastAbort = controller;
    forecastMetaEl.classList.remove('error');
    forecastMetaEl.textContent = `Fetching +${horizon}m...`;

    try {
      const data = await NGP_API.fetchForecast(activeCityId, horizon, controller.signal);
      if (forecastAbort !== controller || !layerForecastCheckbox.checked) return;
      lastForecastFetchMs = Date.now();
      renderForecastMarkers(data);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      forecastLayerGroup.clearLayers();
      forecastMetaEl.classList.add('error');
      forecastMetaEl.textContent =
        err instanceof Error ? err.message : 'Forecast service unavailable';
    }
  }

  /** @param {boolean} enabled */
  function setForecastOverlayEnabled(enabled) {
    layerForecastCheckbox.checked = enabled;
    forecastPill.classList.toggle('hidden', !enabled);
    if (enabled) {
      forecastLayerGroup.addTo(map);
      refreshForecastOverlay(forecastHorizonMin);
    } else {
      if (forecastAbort) {
        forecastAbort.abort();
        forecastAbort = null;
      }
      forecastLayerGroup.clearLayers();
      map.removeLayer(forecastLayerGroup);
    }
  }

  layerForecastCheckbox.addEventListener('change', () => {
    setForecastOverlayEnabled(layerForecastCheckbox.checked);
  });

  forecastCloseBtn.addEventListener('click', () => {
    setForecastOverlayEnabled(false);
  });

  for (const btn of forecastHorizonBtns) {
    btn.addEventListener('click', () => {
      const raw = Number(btn.dataset.horizon);
      /** @type {5 | 10 | 15} */
      const nextHorizon = raw === 5 ? 5 : raw === 10 ? 10 : 15;
      forecastHorizonMin = nextHorizon;
      for (const other of forecastHorizonBtns) {
        const isActive = other === btn;
        other.classList.toggle('active', isActive);
        other.setAttribute('aria-pressed', String(isActive));
      }
      refreshForecastOverlay(forecastHorizonMin);
    });
  }

  // ── Alerts Drawer Collapse ──
  /** @param {boolean} open */
  function setDrawerOpen(open) {
    alertsDrawer.classList.toggle('collapsed', !open);
    drawerOpenBtn.classList.toggle('hidden', open);
  }

  setDrawerOpen(!window.matchMedia('(max-width: 768px)').matches);
  drawerCloseBtn.addEventListener('click', () => setDrawerOpen(false));
  drawerOpenBtn.addEventListener('click', () => setDrawerOpen(true));

  // ── Map Layer Rendering ──
  function renderIncidents() {
    incidentsLayerGroup.clearLayers();
    const incidents = Array.isArray(latestState.incidents) ? latestState.incidents : [];

    for (const inc of incidents) {
      const delayMin =
        inc.delaySec > 0 ? `${Math.round(inc.delaySec / 60)}m delay` : 'Active incident';
      const corridor = inc.from
        ? `${inc.from}${inc.to ? ` to ${inc.to}` : ''}`
        : `${activeCityName} corridor`;
      const popupFn = () =>
        NGP_RENDER.buildPopupEl(inc.description || 'Traffic Incident', [
          `${corridor} · ${delayMin}`
        ]);
      const geom = inc.geometry;

      if (
        geom &&
        geom.type === 'LineString' &&
        Array.isArray(geom.coordinates) &&
        geom.coordinates.length >= 2
      ) {
        const latLngs = /** @type {Array<[number, number]>} */ (geom.coordinates).map(
          ([lng, lat]) => /** @type {[number, number]} */ ([lat, lng])
        );
        L.polyline(latLngs, { color: '#F59E0B', weight: 4, opacity: 0.9 })
          .bindPopup(popupFn)
          .addTo(incidentsLayerGroup);
      } else if (geom && geom.type === 'MultiLineString' && Array.isArray(geom.coordinates)) {
        for (const line of /** @type {Array<Array<[number, number]>>} */ (geom.coordinates)) {
          if (!Array.isArray(line) || line.length < 2) continue;
          const latLngs = line.map(
            ([lng, lat]) => /** @type {[number, number]} */ ([lat, lng])
          );
          L.polyline(latLngs, { color: '#F59E0B', weight: 4, opacity: 0.9 })
            .bindPopup(popupFn)
            .addTo(incidentsLayerGroup);
        }
      }

      if (Number.isFinite(inc.lat) && Number.isFinite(inc.lng)) {
        L.circleMarker([inc.lat, inc.lng], {
          radius: 5,
          color: '#FFFFFF',
          weight: 1.5,
          fillColor: '#F59E0B',
          fillOpacity: 0.95
        })
          .bindPopup(popupFn)
          .addTo(incidentsLayerGroup);
      }
    }
  }

  /**
   * @param {NgpAlertPrediction} alert
   * @returns {Array<string>}
   */
  function buildAlertPopupLines(alert) {
    const alertAge = NGP_RENDER.formatAlertAge(alert);
    const stationLine = alert.nearestStation
      ? `Nearest station (straight-line): ${alert.nearestStation.shortName} (~${alert.nearestStation.distanceKm} km)`
      : '';
    return [
      `${alert.badge} · Score ${alert.severityScore}/100 · ${alert.currentSpeed} km/h vs ${alert.freeFlowSpeed} km/h`,
      alertAge ? `Measured ${alertAge}${alert.stale ? ' (STALE)' : ''}` : '',
      alert.reason,
      stationLine
    ];
  }

  function renderAll() {
    NGP_RENDER.renderStatusBar(statusDom, latestState, () => {
      if (!usingOsmFallback) {
        const activeTheme = document.documentElement.getAttribute('data-theme') || 'light';
        setBaseLayer(activeTheme, true);
      }
    });
    renderIncidents();

    alertsLayerGroup.clearLayers();
    alertMarkersById.clear();
    const predictions = Array.isArray(latestState.predictions) ? latestState.predictions : [];

    NGP_RENDER.renderAlertsPanel(
      alertsDom,
      predictions,
      activeCityName,
      (alert) => {
        if (alert.severity === 'HIGH' && !alert.stale) {
          const pulseIcon = L.divIcon({
            className: 'alert-pulse-wrapper',
            html: '<span class="alert-pulse-ring"></span><span class="alert-pulse-core"></span>',
            iconSize: [20, 20],
            iconAnchor: [10, 10]
          });
          const marker = L.marker([alert.lat, alert.lng], { icon: pulseIcon });
          marker.bindTooltip(`${alert.name} · ${alert.currentSpeed} km/h · ${alert.badge}`, {
            direction: 'top',
            offset: [0, -10]
          });
          marker.bindPopup(() => NGP_RENDER.buildPopupEl(alert.name, buildAlertPopupLines(alert)));
          marker.addTo(alertsLayerGroup);
          alertMarkersById.set(alert.id, marker);
        }
      },
      (alert) => {
        if (!layerAlertsCheckbox.checked) {
          layerAlertsCheckbox.checked = true;
          alertsLayerGroup.addTo(map);
        }
        map.flyTo([alert.lat, alert.lng], 15, { duration: 0.6 });
        const marker = alertMarkersById.get(alert.id);
        if (marker) {
          marker.openPopup();
        } else {
          L.popup()
            .setLatLng([alert.lat, alert.lng])
            .setContent(NGP_RENDER.buildPopupEl(alert.name, buildAlertPopupLines(alert)))
            .openOn(map);
        }
      }
    );
  }

  setInterval(() => {
    NGP_RENDER.renderStatusBar(statusDom, latestState);
  }, 30_000);

  // ── Socket.IO Connection ──
  const socket = io();
  socket.on('traffic:state', (state) => {
    if (!state || typeof state !== 'object') return;
    if (cityResolved && state.cityId && state.cityId !== activeCityId) return;
    latestState = state;
    renderAll();

    const now = Date.now();
    if (layerForecastCheckbox.checked && now - lastForecastFetchMs >= 30_000) {
      refreshForecastOverlay(forecastHorizonMin);
    }
    if (now - lastTileRefreshMs >= 120_000) {
      lastTileRefreshMs = now;
      tileVersion = now;
      const activeTheme = document.documentElement.getAttribute('data-theme') || 'light';
      trafficFlowLayer.setUrl(buildTrafficTileUrl(activeTheme, tileVersion));
    }
  });

  // ── Search & Routing Orchestration ──
  const routeController = NGP_SEARCH_ROUTE.createSearchRouteController({
    map,
    routeLayerGroup,
    getActiveCityId: () => activeCityId,
    api: NGP_API,
    render: NGP_RENDER,
    dom: {
      originInput,
      destInput,
      originDropdown,
      destDropdown,
      clearRouteBtn,
      routeStatus,
      routeCards,
      cardFastest,
      cardShortest,
      fastestTimeEl,
      fastestMetaEl,
      shortestTimeEl,
      shortestMetaEl
    }
  });

  // Fallback binding for initial static chips before /api/cities/:id completes
  document.querySelectorAll('.chip').forEach((node) => {
    const chip = /** @type {HTMLElement} */ (node);
    chip.addEventListener('click', () => {
      routeController.handleQuickChipSelect({
        name: String(chip.dataset.name || chip.textContent || ''),
        lat: Number(chip.dataset.lat),
        lng: Number(chip.dataset.lng)
      });
    });
  });

  async function initActiveCity() {
    try {
      const catalog = await NGP_API.fetchCities();
      const requested = (new URLSearchParams(window.location.search).get('city') || '')
        .trim()
        .toLowerCase();
      const ids = Array.isArray(catalog.ids) ? catalog.ids : [];
      activeCityId =
        requested && ids.includes(requested) ? requested : catalog.defaultCityId || 'nagpur';
      cityResolved = true;

      try {
        const city = await NGP_API.fetchCityDetail(activeCityId);
        activeCityName = city.name || activeCityId;
        document.title = `${activeCityName} Live Traffic`;
        mapEl.setAttribute('aria-label', `${activeCityName} live traffic map`);
        routeBrandTitle.textContent = `${activeCityName} Route`;
        statusBrandTitle.textContent = `${activeCityName} Live`;
        if (city.map && city.map.center) {
          if (Number.isFinite(Number(city.map.minZoom))) map.setMinZoom(Number(city.map.minZoom));
          if (Number.isFinite(Number(city.map.maxZoom))) map.setMaxZoom(Number(city.map.maxZoom));
          map.setView([city.map.center.lat, city.map.center.lng], Number(city.map.zoom || 13));
          mapEl.dataset.center = `${city.map.center.lat},${city.map.center.lng}`;
        }
        NGP_RENDER.renderQuickChips(quickChipsEl, city.landmarks, (place) => {
          routeController.handleQuickChipSelect(place);
        });
        const activeTheme = document.documentElement.getAttribute('data-theme') || 'light';
        setBaseLayer(activeTheme, usingOsmFallback || latestState.tomtomConfigured === false);
        trafficFlowLayer.setUrl(buildTrafficTileUrl(activeTheme, tileVersion));
      } catch (_) {
        // Keep defaults cleanly if city metadata fetch fails transiently
      }

      try {
        latestState = await NGP_API.fetchState(activeCityId);
        renderAll();
      } catch (_) {
        // Socket.IO will deliver subsequent updates
      }
    } catch (_) {
      // Keep default fallback configuration cleanly on transient startup fetch error
    }
  }

  initActiveCity();

  map.on('click', (e) => {
    const lat = Math.round(e.latlng.lat * 10000) / 10000;
    const lng = Math.round(e.latlng.lng * 10000) / 10000;
    const place = { name: `${lat}, ${lng}`, lat, lng };
    if (!routeController.routeState.origin) {
      routeController.setEndpoint('origin', place);
    } else {
      routeController.setEndpoint('destination', place);
    }
  });

  swapBtn.addEventListener('click', () => routeController.swapEndpoints());
  clearRouteBtn.addEventListener('click', () => routeController.clearRoute());
  cardFastest.addEventListener('click', () => {
    routeController.routeState.activeRouteType = 'fastest';
    routeController.applyRouteHighlight();
  });
  cardShortest.addEventListener('click', () => {
    routeController.routeState.activeRouteType = 'shortest';
    routeController.applyRouteHighlight();
  });
})();
