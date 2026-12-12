interface NgpCoordinate {
  lat: number;
  lng: number;
}

interface NgpCityLandmark {
  id: string;
  label: string;
  name?: string;
  lat: number;
  lng: number;
}

interface NgpCitiesCatalog {
  defaultCityId: string;
  ids: string[];
  cities: Array<{
    id: string;
    name: string;
    status: string;
    junctions: number;
    keyJunctions: number;
    stations: number;
    landmarks: number;
  }>;
}

interface NgpCityDetail {
  id: string;
  name: string;
  country: string;
  timezone: string;
  locale: string;
  status: string;
  map?: {
    center: NgpCoordinate;
    zoom: number;
    minZoom?: number;
    maxZoom?: number;
  };
  landmarks?: NgpCityLandmark[];
}

interface NgpWeatherInfo {
  temperatureC: number;
  precipitation: number;
  weatherCode: number;
  condition: string;
  updatedAt?: string;
}

interface NgpFeedHealth {
  status: 'healthy' | 'degraded' | 'stale';
  freshCount: number;
  totalMonitored: number;
  completenessPct: number;
  incidentsStale?: boolean;
  incidentsStatus?: string;
}

interface NgpIncidentGeometry {
  type: 'Point' | 'LineString' | 'MultiLineString';
  coordinates: unknown;
}

interface NgpIncidentRecord {
  id: string;
  lat: number;
  lng: number;
  geometry?: NgpIncidentGeometry | null;
  iconCategory?: number;
  magnitudeOfDelay?: number;
  description?: string;
  from?: string;
  to?: string;
  delaySec: number;
}

interface NgpNearestStation {
  id: string;
  name: string;
  shortName: string;
  zone?: string;
  lat: number;
  lng: number;
  distanceKm: number;
  distanceMethod?: string;
}

interface NgpAlertPrediction {
  id: string;
  name: string;
  lat: number;
  lng: number;
  roadType?: string;
  currentSpeed: number;
  freeFlowSpeed: number;
  congestionPct?: number;
  confidence?: number | null;
  lowConfidence?: boolean;
  stale: boolean;
  ageSec?: number;
  fetchedAt?: string | null;
  severityScore: number;
  trend?: string;
  roadClosure?: boolean;
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
  category: string;
  badge: string;
  action?: string;
  reason: string;
  nearestStation?: NgpNearestStation | null;
}

interface NgpTrafficState {
  cityId?: string;
  polled?: boolean;
  updatedAt: string | null;
  lastSuccessAt: {
    flow?: string | null;
    incidents?: string | null;
    weather?: string | null;
  } | null;
  stale: boolean;
  staleSources?: string[];
  freshnessThresholdsMs?: Record<string, number>;
  feedHealth?: NgpFeedHealth;
  tomtomConfigured?: boolean;
  weather: NgpWeatherInfo | null;
  junctions?: unknown[];
  incidents?: NgpIncidentRecord[];
  predictions?: NgpAlertPrediction[];
}

interface NgpPlaceResult {
  name: string;
  address?: string;
  lat: number;
  lng: number;
}

interface NgpRouteOption {
  distanceKm: number;
  travelTimeMin: number;
  trafficDelayMin: number;
  coordinates: Array<[number, number]>;
}

interface NgpRouteComparison {
  fastest: NgpRouteOption;
  shortest: NgpRouteOption;
}

interface NgpForecastNode {
  id: string;
  name: string;
  lat: number;
  lng: number;
  road_type: string;
  predicted_congestion_pct: number;
  current_congestion_pct: number;
  delta_pct: number;
  lower_pct: number;
  upper_pct: number;
  severity: 'clear' | 'moderate' | 'severe';
  confidence: 'high' | 'medium' | 'low';
}

interface NgpForecastResponse {
  city: string;
  horizon_min: 5 | 10 | 15;
  generated_at: string;
  model: string;
  adj_mode: string;
  is_live_data: boolean;
  data_source: string;
  input_mode: 'live_snapshot' | 'explicit_window' | 'demo_window';
  regime?: 'peak' | 'off_peak';
  calibration_method?: string;
  nominal_coverage?: number;
  interval_half_width_pct?: number;
  history_steps_observed: number;
  bootstrap_seeded: boolean;
  live_junctions_present: number;
  inference_latency_ms: number;
  uncertainty_mae_pct: number;
  mae_band_pct?: number;
  nodes: NgpForecastNode[];
}

interface NgpRouteState {
  origin: NgpPlaceResult | null;
  destination: NgpPlaceResult | null;
  activeRouteType: 'fastest' | 'shortest';
  routes: NgpRouteComparison | null;
  fastestLine: LeafletPolyline | null;
  shortestLine: LeafletPolyline | null;
}

interface NgpStatusDom {
  setupBanner: HTMLElement;
  liveIndicator: HTMLElement;
  updatedText: HTMLElement;
  staleBadge: HTMLElement;
  sourcesFreshness: HTMLElement;
  weatherSep: HTMLElement;
  weatherText: HTMLElement;
}

interface NgpAlertsDom {
  alertsCount: HTMLElement;
  drawerOpenCount: HTMLElement;
  alertsList: HTMLElement;
}

interface NgpRouteSummaryDom {
  fastestTimeEl: HTMLElement;
  fastestMetaEl: HTMLElement;
  shortestTimeEl: HTMLElement;
  shortestMetaEl: HTMLElement;
  cardFastest: HTMLElement;
  cardShortest: HTMLElement;
  routeCards: HTMLElement;
}

interface NgpApiClient {
  fetchCities: (signal?: AbortSignal) => Promise<NgpCitiesCatalog>;
  fetchCityDetail: (cityId: string, signal?: AbortSignal) => Promise<NgpCityDetail>;
  fetchState: (cityId: string, signal?: AbortSignal) => Promise<NgpTrafficState>;
  searchPlaces: (
    cityId: string,
    query: string,
    signal?: AbortSignal
  ) => Promise<{ city?: string; results?: NgpPlaceResult[] }>;
  fetchRoute: (
    cityId: string,
    origin: NgpPlaceResult,
    dest: NgpPlaceResult,
    signal?: AbortSignal
  ) => Promise<NgpRouteComparison>;
  fetchForecast: (
    cityId: string,
    horizonMin?: 5 | 10 | 15,
    signal?: AbortSignal
  ) => Promise<NgpForecastResponse>;
}

interface NgpRenderModule {
  formatRelativeTime: (isoString: string | null | undefined) => string;
  formatShortAge: (isoString: string | null | undefined) => string;
  formatTrendLabel: (trend: string | undefined) => string;
  formatAlertAge: (alert: NgpAlertPrediction | null | undefined) => string | null;
  isClientDetectedStale: (state: NgpTrafficState | null | undefined) => boolean;
  buildPopupEl: (title: string, lines: Array<string | null | undefined>) => HTMLElement;
  createShieldIcon: () => SVGSVGElement;
  renderStatusBar: (
    dom: NgpStatusDom,
    state: NgpTrafficState,
    onMissingTomTomKey?: () => void
  ) => void;
  renderAlertsPanel: (
    dom: NgpAlertsDom,
    predictions: NgpAlertPrediction[],
    cityName: string,
    renderAlertItem: (alert: NgpAlertPrediction) => void,
    onSelectAlert: (alert: NgpAlertPrediction) => void
  ) => void;
  renderQuickChips: (
    containerEl: HTMLElement | null,
    landmarks: NgpCityLandmark[] | undefined,
    onSelectPlace: (place: NgpPlaceResult) => void
  ) => void;
  renderAutocompleteDropdown: (
    dropdownEl: HTMLElement,
    items: NgpPlaceResult[],
    onSelectItem: (item: NgpPlaceResult) => void
  ) => void;
  renderRouteSummary: (dom: NgpRouteSummaryDom, routes: NgpRouteComparison) => void;
  setRouteMessage: (routeStatusEl: HTMLElement, text: string, isError: boolean) => void;
}

interface NgpSearchRouteController {
  routeState: NgpRouteState;
  cancelPlaceSearch: (role: 'origin' | 'destination') => void;
  setEndpoint: (role: 'origin' | 'destination', place: NgpPlaceResult) => void;
  handleQuickChipSelect: (place: NgpPlaceResult) => void;
  calculateRoute: () => Promise<void>;
  swapEndpoints: () => void;
  clearRoute: () => void;
  applyRouteHighlight: () => void;
}

interface NgpSearchRouteModule {
  createSearchRouteController: (deps: {
    map: LeafletMap;
    routeLayerGroup: LeafletLayerGroup;
    getActiveCityId: () => string;
    api: NgpApiClient;
    render: NgpRenderModule;
    dom: NgpRouteSummaryDom & {
      originInput: HTMLInputElement;
      destInput: HTMLInputElement;
      originDropdown: HTMLElement;
      destDropdown: HTMLElement;
      clearRouteBtn: HTMLElement;
      routeStatus: HTMLElement;
    };
  }) => NgpSearchRouteController;
}

interface LeafletLayer {
  addTo: (target: LeafletMap | LeafletLayerGroup) => this;
  remove?: () => this;
}

interface LeafletTileLayer extends LeafletLayer {
  on: (event: string, fn: () => void) => this;
  off: (event: string, fn: () => void) => this;
  bringToBack: () => this;
  setUrl: (url: string) => this;
}

interface LeafletPolyline extends LeafletLayer {
  bindPopup: (fn: () => HTMLElement) => this;
  on: (event: string, fn: () => void) => this;
  setStyle: (style: { opacity?: number; weight?: number }) => this;
  bringToFront: () => this;
}

interface LeafletMarker extends LeafletLayer {
  bindTooltip: (text: string, opts?: Record<string, unknown>) => this;
  bindPopup: (fn: () => HTMLElement) => this;
  openPopup: () => this;
}

interface LeafletPopup {
  setLatLng: (coords: [number, number]) => this;
  setContent: (el: HTMLElement) => this;
  openOn: (map: LeafletMap) => this;
}

interface LeafletLayerGroup extends LeafletLayer {
  clearLayers: () => this;
}

interface LeafletBounds {
  isValid: () => boolean;
}

interface LeafletMap {
  removeLayer: (layer: LeafletLayer) => this;
  setMinZoom: (zoom: number) => this;
  setMaxZoom: (zoom: number) => this;
  setView: (center: [number, number], zoom: number) => this;
  fitBounds: (bounds: LeafletBounds, opts?: Record<string, unknown>) => this;
  flyTo: (center: [number, number], zoom: number, opts?: Record<string, unknown>) => this;
  on: (event: 'click', fn: (e: { latlng: { lat: number; lng: number } }) => void) => this;
}

declare const L: {
  map: (id: string, opts?: Record<string, unknown>) => LeafletMap;
  control: {
    zoom: (opts?: Record<string, unknown>) => { addTo: (map: LeafletMap) => void };
  };
  tileLayer: (url: string, opts?: Record<string, unknown>) => LeafletTileLayer;
  layerGroup: () => LeafletLayerGroup;
  polyline: (coords: Array<[number, number]>, opts?: Record<string, unknown>) => LeafletPolyline;
  circleMarker: (coords: [number, number], opts?: Record<string, unknown>) => LeafletMarker;
  divIcon: (opts: Record<string, unknown>) => unknown;
  marker: (coords: [number, number], opts?: Record<string, unknown>) => LeafletMarker;
  popup: () => LeafletPopup;
  latLngBounds: (coords: Array<[number, number]>) => LeafletBounds;
};

declare function io(): {
  on: (event: string, fn: (payload: NgpTrafficState) => void) => void;
};

declare const NGP_TILE_FALLBACK: {
  DEFAULT_TILE_FALLBACK_THRESHOLD: number;
  DEFAULT_TILE_FALLBACK_WINDOW_MS: number;
  createTileErrorTracker: (opts?: { threshold?: number; windowMs?: number }) => {
    recordError: (nowMs?: number) => boolean;
    isTriggered: () => boolean;
    recentCount: (nowMs?: number) => number;
    reset: () => void;
  };
};

declare var NGP_API: NgpApiClient;
declare var NGP_RENDER: NgpRenderModule;
declare var NGP_SEARCH_ROUTE: NgpSearchRouteModule;
