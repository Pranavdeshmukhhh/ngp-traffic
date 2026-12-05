(function () {
  'use strict';

  /**
   * Format an ISO timestamp into a human-friendly relative age string.
   * @param {string | null | undefined} isoString
   * @returns {string}
   */
  function formatRelativeTime(isoString) {
    if (!isoString) return 'Waiting for update';
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(isoString).getTime()) / 1000));
    if (diffSec < 60) return 'Just now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    return `${Math.floor(diffMin / 60)}h ago`;
  }

  /**
   * @param {string | null | undefined} isoString
   * @returns {string}
   */
  function formatShortAge(isoString) {
    if (!isoString) return 'offline';
    const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(isoString)) / 1000));
    if (diffSec < 60) return 'now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m`;
    return `${Math.floor(diffMin / 60)}h`;
  }

  /**
   * @param {string | undefined} trend
   * @returns {string}
   */
  function formatTrendLabel(trend) {
    if (trend === 'worsening') return 'Rising';
    if (trend === 'improving') return 'Clearing';
    return 'Stable';
  }

  /**
   * @param {NgpAlertPrediction | null | undefined} alert
   * @returns {string | null}
   */
  function formatAlertAge(alert) {
    /** @type {number | null} */
    let ageSec =
      alert && alert.ageSec !== undefined && Number.isFinite(Number(alert.ageSec))
        ? Math.max(0, Math.floor(Number(alert.ageSec)))
        : null;
    if (ageSec === null && alert && alert.fetchedAt) {
      const parsedMs = Date.parse(alert.fetchedAt);
      if (Number.isFinite(parsedMs)) {
        ageSec = Math.max(0, Math.floor((Date.now() - parsedMs) / 1000));
      }
    }
    if (ageSec === null) return null;
    if (ageSec < 60) return `${ageSec}s ago`;
    const mins = Math.floor(ageSec / 60);
    if (mins < 60) return `${mins}m ago`;
    return `${Math.floor(mins / 60)}h ago`;
  }

  /**
   * @param {NgpTrafficState | null | undefined} state
   * @returns {boolean}
   */
  function isClientDetectedStale(state) {
    if (!state) return false;
    if (state.stale === true) return true;
    const thresholds = state.freshnessThresholdsMs;
    if (!thresholds || typeof thresholds !== 'object') return false;
    /** @type {Record<string, string | null | undefined>} */
    const sources = state.lastSuccessAt || {};
    /** @type {Record<string, number>} */
    const thresholdMap = thresholds;
    const now = Date.now();
    const active = state.tomtomConfigured ? ['flow', 'incidents', 'weather'] : ['weather'];
    return active.some((src) => {
      const ts = sources[src];
      const limit = Number(thresholdMap[src]);
      if (!ts || !Number.isFinite(limit) || limit <= 0) return false;
      return now - Date.parse(ts) > limit;
    });
  }

  /**
   * Build a Leaflet popup DOM element using textContent only (XSS-safe).
   * @param {string} title
   * @param {Array<string | null | undefined>} lines
   * @returns {HTMLElement}
   */
  function buildPopupEl(title, lines) {
    const wrap = document.createElement('div');
    const titleEl = document.createElement('div');
    titleEl.className = 'map-popup-title';
    titleEl.textContent = title;
    wrap.appendChild(titleEl);

    lines.forEach((line, idx) => {
      if (!line) return;
      const lineEl = document.createElement('div');
      lineEl.className = idx === 0 ? 'map-popup-meta' : 'map-popup-meta map-popup-sub';
      lineEl.textContent = line;
      wrap.appendChild(lineEl);
    });
    return wrap;
  }

  /** @returns {SVGSVGElement} */
  function createShieldIcon() {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(svgNS, 'path');
    p.setAttribute('d', 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z');
    svg.appendChild(p);
    return svg;
  }

  /**
   * @param {NgpStatusDom} dom
   * @param {NgpTrafficState} state
   * @param {() => void} [onMissingTomTomKey]
   */
  function renderStatusBar(dom, state, onMissingTomTomKey) {
    dom.setupBanner.classList.toggle('hidden', Boolean(state.tomtomConfigured));
    if (state.tomtomConfigured === false && typeof onMissingTomTomKey === 'function') {
      onMissingTomTomKey();
    }

    const isStale = isClientDetectedStale(state);
    const sources = state.lastSuccessAt || {};
    const fh = state.feedHealth;
    const feedSuffix =
      fh && Number.isFinite(fh.freshCount) && Number.isFinite(fh.totalMonitored)
        ? ` · Feed ${fh.status} (${fh.freshCount}/${fh.totalMonitored})`
        : '';
    const summaryText = state.tomtomConfigured
      ? `Flow ${formatShortAge(sources.flow)} · Inc ${formatShortAge(sources.incidents)} · Weather ${formatShortAge(sources.weather)}${feedSuffix}`
      : `Weather ${formatShortAge(sources.weather)}`;

    const degraded = Boolean(fh && fh.status === 'degraded');
    dom.updatedText.textContent = state.updatedAt ? formatRelativeTime(state.updatedAt) : 'No live feed';
    dom.updatedText.title = summaryText;
    dom.liveIndicator.classList.toggle('stale', isStale || degraded || !state.updatedAt);
    dom.staleBadge.classList.toggle('hidden', !(isStale || degraded));
    dom.staleBadge.textContent = degraded && !isStale ? 'Degraded' : 'Stale';
    dom.staleBadge.title = summaryText;

    dom.sourcesFreshness.textContent = summaryText;
    dom.sourcesFreshness.classList.toggle('stale', isStale || degraded);

    if (state.weather) {
      dom.weatherSep.classList.remove('hidden');
      dom.weatherText.classList.remove('hidden');
      dom.weatherText.textContent = `${state.weather.temperatureC}°C · ${state.weather.condition}`;
    } else {
      dom.weatherSep.classList.add('hidden');
      dom.weatherText.classList.add('hidden');
    }
  }

  /**
   * @param {NgpAlertsDom} dom
   * @param {NgpAlertPrediction[]} predictions
   * @param {string} cityName
   * @param {(alert: NgpAlertPrediction) => void} renderAlertItem
   * @param {(alert: NgpAlertPrediction) => void} onSelectAlert
   */
  function renderAlertsPanel(dom, predictions, cityName, renderAlertItem, onSelectAlert) {
    dom.alertsCount.textContent = String(predictions.length);
    dom.drawerOpenCount.textContent = String(predictions.length);

    if (predictions.length === 0) {
      dom.alertsList.replaceChildren();
      const empty = document.createElement('div');
      empty.className = 'alerts-empty';
      const p = document.createElement('p');
      p.textContent = `Traffic flowing smoothly across monitored ${cityName} junctions.`;
      empty.appendChild(p);
      dom.alertsList.appendChild(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const alert of predictions) {
      renderAlertItem(alert);
      const alertAge = formatAlertAge(alert);

      const card = document.createElement('button');
      card.type = 'button';
      card.className = alert.stale ? 'alert-card stale' : 'alert-card';

      const top = document.createElement('div');
      top.className = 'alert-card-top';
      const junctionEl = document.createElement('span');
      junctionEl.className = 'alert-junction';
      junctionEl.textContent = alert.name;
      const badgeWrap = document.createElement('span');
      badgeWrap.className = 'alert-card-badges';
      if (alert.stale) {
        const staleEl = document.createElement('span');
        staleEl.className = 'alert-stale-badge';
        staleEl.textContent = 'STALE';
        badgeWrap.appendChild(staleEl);
      }
      const badgeEl = document.createElement('span');
      badgeEl.className = `alert-badge ${alert.category}`;
      badgeEl.textContent = alert.badge;
      badgeWrap.appendChild(badgeEl);
      top.append(junctionEl, badgeWrap);

      const metaRow = document.createElement('div');
      metaRow.className = 'alert-meta-row';
      const scoreEl = document.createElement('span');
      scoreEl.className = 'alert-score';
      scoreEl.textContent = `Score ${alert.severityScore}/100`;
      const trendKey = alert.trend || 'stable';
      const trendEl = document.createElement('span');
      trendEl.className = `trend-badge ${trendKey}`;
      trendEl.textContent = formatTrendLabel(trendKey);
      metaRow.append(scoreEl, trendEl);
      if (alertAge) {
        const ageEl = document.createElement('span');
        ageEl.className = 'alert-age';
        ageEl.textContent = alertAge;
        metaRow.appendChild(ageEl);
      }

      const speedEl = document.createElement('div');
      speedEl.className = 'alert-speed';
      speedEl.textContent = `${alert.currentSpeed} km/h vs ${alert.freeFlowSpeed} km/h`;

      const reasonEl = document.createElement('div');
      reasonEl.className = 'alert-reason';
      reasonEl.textContent = alert.reason;

      card.append(top, metaRow, speedEl, reasonEl);

      if (alert.nearestStation) {
        const stationDiv = document.createElement('div');
        stationDiv.className = 'alert-station';
        const stationText = document.createElement('span');
        stationText.textContent = `${alert.nearestStation.shortName} · ~${alert.nearestStation.distanceKm} km (straight-line)`;
        stationDiv.append(createShieldIcon(), stationText);
        card.appendChild(stationDiv);
      }

      card.addEventListener('click', () => onSelectAlert(alert));
      fragment.appendChild(card);
    }

    dom.alertsList.replaceChildren(fragment);
  }

  /**
   * @param {HTMLElement | null} containerEl
   * @param {NgpCityLandmark[] | undefined} landmarks
   * @param {(place: NgpPlaceResult) => void} onSelectPlace
   */
  function renderQuickChips(containerEl, landmarks, onSelectPlace) {
    if (!containerEl || !Array.isArray(landmarks) || landmarks.length === 0) return;
    const frag = document.createDocumentFragment();
    for (const lm of landmarks) {
      if (!lm || !Number.isFinite(Number(lm.lat)) || !Number.isFinite(Number(lm.lng))) continue;
      const btn = document.createElement('button');
      btn.className = 'chip';
      btn.type = 'button';
      const fullName = String(lm.name || lm.label || '');
      btn.textContent = String(lm.label || fullName);
      btn.addEventListener('click', () => {
        onSelectPlace({
          name: fullName,
          lat: Number(lm.lat),
          lng: Number(lm.lng)
        });
      });
      frag.appendChild(btn);
    }
    containerEl.replaceChildren(frag);
  }

  /**
   * @param {HTMLElement} dropdownEl
   * @param {NgpPlaceResult[]} items
   * @param {(item: NgpPlaceResult) => void} onSelectItem
   */
  function renderAutocompleteDropdown(dropdownEl, items, onSelectItem) {
    if (items.length === 0) {
      dropdownEl.classList.add('hidden');
      dropdownEl.replaceChildren();
      return;
    }

    dropdownEl.replaceChildren();
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'autocomplete-item';
      const nameEl = document.createElement('span');
      nameEl.className = 'autocomplete-name';
      nameEl.textContent = item.name;
      const addrEl = document.createElement('span');
      addrEl.className = 'autocomplete-address';
      addrEl.textContent = item.address || '';
      btn.append(nameEl, addrEl);
      btn.addEventListener('click', () => onSelectItem(item));
      dropdownEl.appendChild(btn);
    }
    dropdownEl.classList.remove('hidden');
  }

  /**
   * @param {NgpRouteSummaryDom} dom
   * @param {NgpRouteComparison} routes
   */
  function renderRouteSummary(dom, routes) {
    dom.fastestTimeEl.textContent = `${routes.fastest.travelTimeMin} min`;
    dom.fastestMetaEl.textContent =
      routes.fastest.trafficDelayMin > 0
        ? `${routes.fastest.distanceKm} km (+${routes.fastest.trafficDelayMin}m delay)`
        : `${routes.fastest.distanceKm} km`;

    dom.shortestTimeEl.textContent = `${routes.shortest.travelTimeMin} min`;
    dom.shortestMetaEl.textContent =
      routes.shortest.trafficDelayMin > 0
        ? `${routes.shortest.distanceKm} km (+${routes.shortest.trafficDelayMin}m delay)`
        : `${routes.shortest.distanceKm} km`;

    dom.routeCards.classList.remove('hidden');
  }

  /**
   * @param {HTMLElement} routeStatusEl
   * @param {string} text
   * @param {boolean} isError
   */
  function setRouteMessage(routeStatusEl, text, isError) {
    if (!text) {
      routeStatusEl.classList.add('hidden');
      routeStatusEl.textContent = '';
      routeStatusEl.classList.remove('error');
      return;
    }
    routeStatusEl.textContent = text;
    routeStatusEl.classList.toggle('error', Boolean(isError));
    routeStatusEl.classList.remove('hidden');
  }

  window.NGP_RENDER = {
    formatRelativeTime,
    formatShortAge,
    formatTrendLabel,
    formatAlertAge,
    isClientDetectedStale,
    buildPopupEl,
    createShieldIcon,
    renderStatusBar,
    renderAlertsPanel,
    renderQuickChips,
    renderAutocompleteDropdown,
    renderRouteSummary,
    setRouteMessage
  };
})();
