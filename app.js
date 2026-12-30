(() => {
  'use strict';
  const CITY = { lat: 59.9398, lon: 30.3146 };
  const modes = {
    clear: { minutes: 45, cloud: 20, low: 10 },
    sunny: { minutes: 30, cloud: 60, low: 30 },
    breaks: { minutes: 10 }
  };
  const HOUR_FIELDS = ['cloud_cover', 'cloud_cover_low', 'sunshine_duration', 'precipitation'];
  const state = { start: { ...CITY }, useLocation: false, points: [], horizon: 'today', radius: 100, mode: 'sunny', weatherLoaded: false, lastUpdated: null, best: null, runId: 0, refreshId: 0 };
  const $ = id => document.getElementById(id);
  const map = L.map('map', { zoomSnap: .25, zoomControl: false, preferCanvas: true }).setView([CITY.lat, CITY.lon], 7);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
    maxZoom: 19
  }).addTo(map);
  const radiusLayer = L.circle([CITY.lat, CITY.lon], { radius: 100000, color: '#1686c4', weight: 2, dashArray: '7 8', fillColor: '#1686c4', fillOpacity: .055, interactive: false }).addTo(map);
  const routeLayer = L.layerGroup().addTo(map), pointsLayer = L.layerGroup().addTo(map);
  let startMarker = L.marker([CITY.lat, CITY.lon], { icon: icon('start-marker'), zIndexOffset: 800 }).addTo(map).bindPopup('Точка старта');
  const excludedLayer = L.layerGroup();
  const minimumOptions = [.5, 1, 1.5, 2, 3, 4];
  state.minimum = 1;
  const loading = $('loading-overlay');
  function icon(className, diameter = 12) {
    return L.divIcon({ className: 'forecast-pin', html: `<span class="${className}" style="--diameter:${diameter}px"></span>`, iconSize: [20, 20], iconAnchor: [10, 10] });
  }
  function setLoading(on, text) { $('loading-text').textContent = text || 'Загружаем погоду и маршруты…'; loading.classList.toggle('is-hidden', !on); }
  function toast(message) { const el = $('toast'); el.textContent = message; el.classList.add('show'); clearTimeout(toast.timer); toast.timer = setTimeout(() => el.classList.remove('show'), 3200); }
  function haversine(a, b) { const rad = n => n * Math.PI / 180, dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon), x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2; return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x)); }
  const cityPoints = [
    ['Петербург · Центр', CITY.lat, CITY.lon],
    ['Петербург · Беговая', 59.9872, 30.2025],
    ['Петербург · Гражданский проспект', 60.0352, 30.4182],
    ['Петербург · Ладожская', 59.9322, 30.4394],
    ['Петербург · Купчино', 59.8299, 30.3753],
    ['Петербург · Автово', 59.8673, 30.2614],
    ['Петербург · Васильевский остров', 59.9483, 30.2344]
  ];
  state.points = [...cityPoints, ...PLACES].map(([name, lat, lon]) => ({ name, lat, lon }));
  const atStart = p => p.lat === state.start.lat && p.lon === state.start.lon;
  function localDateKey(date) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date); }
  const HOUR = 3600000;
  const parseMoscow = time => Date.parse(time + '+03:00');
  function formatTime(date) { return new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', hour12: false }).format(date); }
  function dayName(key) { const d = new Date(`${key}T12:00:00+03:00`); return new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', weekday: 'long', day: 'numeric', month: 'short' }).format(d); }
  function weatherUrl(points, model) {
    const lat = points.map(p => p.lat.toFixed(4)).join(','), lon = points.map(p => p.lon.toFixed(4)).join(',');
    const params = new URLSearchParams({ latitude: lat, longitude: lon, daily: 'sunrise,sunset,precipitation_sum', hourly: HOUR_FIELDS.join(','), models: model, forecast_days: '7', timezone: 'Europe/Moscow' });
    return `https://api.open-meteo.com/v1/forecast?${params.toString().replaceAll('%2C', ',')}`;
  }
  async function loadModel(points, model) {
    const response = await fetch(weatherUrl(points, model), { cache: 'no-store', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`Open-Meteo вернул ${response.status}`);
    const json = await response.json();
    const rows = Array.isArray(json) ? json : [json];
    if (rows.length !== points.length) throw new Error('Получен неполный прогноз для сетки точек');
    return rows.map(({ hourly: h, daily }, i) => {
      const days = daily.time.map((date, j) => {
        const rise = parseMoscow(daily.sunrise[j]);
        const set = parseMoscow(daily.sunset[j]);
        if (!(rise < set)) throw new Error('Нет данных о световом дне');
        return { date, rise, set, precipitation: daily.precipitation_sum?.[j], hours: [] };
      });
      h.time.forEach((time, j) => {
        // Open-Meteo reports sunshine accumulated over the preceding hour.
        const endOfHour = parseMoscow(time);
        const day = days.find(d => d.date === time.slice(0, 10));
        if (!day) return;
        const start = Math.max(endOfHour - HOUR, day.rise);
        const end = Math.min(endOfHour, day.set);
        if (end <= start) return;
        const seconds = h.sunshine_duration[j];
        if (!Number.isFinite(seconds)) {
          day.incomplete = true;
          return;
        }
        // Clouds are snapshots. Approximate the hour with its two boundaries.
        const mean = values => Number.isFinite(values[j-1]) && Number.isFinite(values[j])
          ? (values[j-1] + values[j]) / 2 : null;
        const sunlight = Math.min(end - start, Math.max(0, seconds * 1000));
        day.hours.push({start, end, sunlight, precipitation: h.precipitation?.[j], low: mean(h.cloud_cover_low), cloud: mean(h.cloud_cover)});
      });
      return { ...points[i], days };
    });
  }
  async function fetchWeather() {
    const points = await loadModel(state.points, 'ecmwf_ifs');
    for (const p of points) p.iconDays = null;
    state.points = points;
    state.iconRequest = null;
    state.weatherLoaded = true;
  }
  async function cityForecast() {
    if (!state.iconRequest) {
      const nearby = state.points.filter(p => haversine(CITY, p) <= 25);
      state.iconRequest = loadModel(nearby, 'icon_global').then(rows => {
        rows.forEach((row, i) => { nearby[i].iconDays = row.days; });
        return true;
      }).catch(error => { console.warn('ICON недоступна', error); return false; });
    }
    return state.iconRequest;
  }
  function possibleBreaks(point, dates, now) {
    if (state.mode !== 'breaks') return [];
    const hints = [];
    for (const date of dates) {
      const iconDay = point.iconDays?.find(d => d.date === date);
      if (iconDay) {
        const day = forecast(iconDay, now);
        if (duration(day.windows) >= state.minimum) {
          hints.push({ ...day, source: 'ICON' });
          continue;
        }
      }
      const day = point.days.find(d => d.date === date);
      if (!day || day.set <= now) continue;
      const windows = [];
      for (const h of day.hours) {
        if (h.end <= now || h.cloud == null || h.low == null || h.cloud > 80 || h.low > 60) continue;
        const last = windows.at(-1);
        if (last?.end === h.start) last.end = h.end;
        else windows.push({ start: Math.max(h.start, now), end: h.end });
      }
      const span = windows.reduce((sum,w) => sum + w.end - w.start, 0);
      if (span >= state.minimum * HOUR) hints.push({ ...day, windows, source: 'Облачность ECMWF' });
    }
    return hints;
  }
  function selectedDates() {
    const today = localDateKey(new Date());
    const length = {today: 1, three: 3, week: 7}[state.horizon];
    return state.points[0].days.map(d => d.date).filter(date => date >= today).slice(0, length);
  }
  function qualifies(hour) {
    const mode = modes[state.mode];
    if (hour.sunlight < mode.minutes * 60000) return false;
    return mode.cloud === undefined || (hour.low !== null && hour.cloud !== null &&
      hour.low <= mode.low && hour.cloud <= mode.cloud);
  }
  function duration(windows, from = 0) {
    // Exact sunny minutes within an hour are unknown. Prorate only the overlapping part.
    let ms = 0;
    for (const window of windows) {
      for (const hour of window.parts) {
        const overlap = Math.max(0, hour.end - Math.max(from, window.start, hour.start));
        ms += hour.sunlight * (overlap / (hour.end - hour.start));
      }
    }
    return ms / HOUR;
  }
  function forecast(day, now) {
    const windows = [];
    for (const hour of day.hours) {
      if (hour.end <= now || !qualifies(hour)) continue;
      const last = windows.at(-1);
      if (last && last.end === hour.start) {
        last.end = hour.end;
        last.parts.push(hour);
      } else {
        windows.push({ start: Math.max(now, hour.start), end: hour.end, parts: [hour] });
      }
    }
    return { ...day, windows };
  }
  function markerDiameter(hours) {
    return Math.round(8 + 7 * Math.sqrt(hours));
  }
  function updateVisibility() {
    const all = $('show-all').checked;
    if (all) excludedLayer.addTo(map);
    else excludedLayer.remove();
    updateLegend();
  }
  function updateLegend() {
    const legend = document.querySelector('.map-legend');
    const bounds = map.getBounds();
    const visible = new Set();
    if (bounds.contains(startMarker.getLatLng())) visible.add('start');
    for (const layer of [pointsLayer, excludedLayer]) {
      if (!map.hasLayer(layer)) continue;
      layer.eachLayer(marker => {
        if (bounds.contains(marker.getLatLng())) visible.add(marker.forecastItem.sun.status);
      });
    }
    for (const entry of legend.querySelectorAll('[data-key]')) {
      entry.hidden = !visible.has(entry.dataset.key);
    }
    legend.querySelector('small').hidden = !['success','warning','late'].some(key => visible.has(key));
    legend.hidden = !visible.size;
  }
  map.on('moveend resize', updateLegend);
  function arrivalStatus(hours) {
    return hours >= 1 ? 'success' : hours >= .1 ? 'warning' : 'late';
  }
  const tripLabels = {success: 'Успеваете', warning: 'Впритык', late: 'Не успеваете'};
  function windowLabel(day) {
    return day.windows.map(w => `${formatTime(w.start)}–${formatTime(w.end)}`).join(', ');
  }
  const mm = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
  function precipitationLabel(day) {
    // Precipitation is accumulated per full forecast hour, not per sunny minute.
    const amounts = day.windows.flatMap(w => w.parts.map(h => h.precipitation));
    const total = amounts.reduce((sum, amount) => sum + amount, 0);
    const hourly = !amounts.every(Number.isFinite) ? 'Осадки в эти часы неизвестны'
      : total > 0 ? `В эти часы ${mm.format(total)} мм осадков` : 'В эти часы без осадков';
    return Number.isFinite(day.precipitation) && day.precipitation > 0
      ? `${hourly} · за сутки ${mm.format(day.precipitation)} мм` : hourly;
  }
  function daylight(day) {
    return `Восход ${formatTime(day.rise)} · Закат ${formatTime(day.set)} МСК`;
  }
  function formulaRoute(point) { const straight = haversine(state.start, point); return { distance: straight * 1.25, hours: straight * 1.25 / 65 + .25, method: 'formula' }; }
  const roads = new Map();
  const routeKey = p => `${state.start.lon},${state.start.lat};${p.lon},${p.lat}`;
  const driveUrl = p => `https://yandex.ru/maps/?rtext=${state.start.lat},${state.start.lon}~${p.lat},${p.lon}&rtt=auto`;
  let nextRequest = 0;
  function routeButton(point) {
    const maps = driveUrl(point);
    const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const webLink = `href="${maps}" target="_blank" rel="noopener noreferrer"`;
    if (!mobile) return `<a class="button button-drive popup-drive" ${webLink}>Маршрут в Яндекс Картах ↗</a>`;
    const params = new URLSearchParams({
      lat_from: state.start.lat, lon_from: state.start.lon,
      lat_to: point.lat, lon_to: point.lon
    });
    return `<a class="button button-drive popup-drive" href="yandexnavi://build_route_on_map?${params}">Маршрут в Яндекс Навигаторе ↗</a>
      <a class="maps-fallback" ${webLink}>Открыть в браузере</a>`;
  }
  async function osrm(url, stillNeeded) {
    while (Date.now() < nextRequest) {
      await new Promise(resolve => setTimeout(resolve, nextRequest - Date.now()));
    }
    if (!stillNeeded()) return null;
    nextRequest = Date.now() + 1050;
    const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error('OSRM unavailable');
    return response.json();
  }
  async function routeTop(points, runId) {
    const top = [...points].sort((a, b) => haversine(state.start, a) - haversine(state.start, b))
      .slice(0, 12).filter(p => !roads.get(routeKey(p))?.route);
    if (!top.length) return [];
    const coords = [`${state.start.lon},${state.start.lat}`, ...top.map(p => `${p.lon},${p.lat}`)].join(';');
    try {
      const url = `https://router.project-osrm.org/table/v1/driving/${coords}?sources=0&annotations=duration,distance`;
      const data = await osrm(url, () => runId === state.runId);
      if (!data) return [];
      if (data.code !== 'Ok') throw new Error('OSRM routing error');
      return top.map((p, i) => ({ point: p, route: Number.isFinite(data.durations?.[0]?.[i + 1]) ? { distance: data.distances[0][i + 1] / 1000, hours: data.durations[0][i + 1] * 1.15 / 3600, method: 'osrm' } : formulaRoute(p) }));
    } catch (error) {
      if (runId === state.runId) console.info('OSRM недоступен, использован расчет по формуле.', error.message);
      return top.map(point => ({ point, route: formulaRoute(point) }));
    }
  }
  async function recalculate(showSpinner = true) {
    if (!state.weatherLoaded) return;
    const runId = ++state.runId;
    if (showSpinner) setLoading(true, 'Пересчитываем солнечные окна…');
    try {
      const breaks = state.mode === 'breaks';
      const hasIcon = breaks && await cityForecast();
      if (runId !== state.runId) return;
      $('model-name').textContent = hasIcon ? 'ECMWF IFS + ICON (СПб)' : breaks ? 'ECMWF IFS · ICON недоступна' : 'ECMWF IFS';
      const dates = selectedDates(), inside = state.points.filter(p => haversine(CITY, p) <= state.radius);
      const now = Date.now();
      const scored = inside.map(point => ({
        point, days: point.days.filter(d => dates.includes(d.date) && d.set > now)
          .map(d => forecast(d, now)).filter(d => duration(d.windows) >= state.minimum)
      }));
      const sunny = scored.filter(item => item.days.length).map(item => item.point);
      const routed = await routeTop(sunny.filter(p => !atStart(p)), runId);
      if (runId !== state.runId) return;
      for (const {point, route} of routed) {
        if (route.method !== 'osrm') continue;
        const key = routeKey(point);
        const entry = roads.get(key) || {};
        entry.route = route;
        roads.set(key, entry);
      }
      for (const item of scored) {
        item.hints = item.days.length ? [] : possibleBreaks(item.point, dates, now);
        item.sun = { status: item.hints.length ? 'possible' : 'cloudy' };
        if (!item.days.length) continue;
        item.route = atStart(item.point) ? {hours: 0, distance: 0, method: 'here'} : roads.get(routeKey(item.point))?.route || formulaRoute(item.point);
        evaluateTrip(item);
      }
      let candidates = scored.filter(x => ['success', 'warning'].includes(x.sun.status));
      if (candidates.length) {
        const earliest = candidates.map(x => x.sun.date).sort()[0];
        candidates = candidates.filter(x => x.sun.date === earliest);
        if (candidates.some(x => x.sun.status === 'success')) {
          candidates = candidates.filter(x => x.sun.status === 'success');
        }
      }
      candidates.sort((a, b) => a.route.hours - b.route.hours);
      state.best = candidates[0] || null;
      state.hints = scored.filter(x => x.hints.length);
      drawMap(scored);
      updateCenterHint();
      $('point-count').textContent = inside.length;
      $('grid-count').textContent = `Солнце по ECMWF · ${sunny.length} из ${inside.length}${state.hints.length ? ' · Возможны просветы — ' + state.hints.length : ''}`;
      const incomplete = inside.some(p => p.days.some(d => dates.includes(d.date) && d.incomplete && d.set > now));
      if (!state.best) renderEmpty(sunny.length > 0, incomplete);
      if (incomplete) $('grid-count').textContent += ' · Прогноз неполный';
    } catch (error) { console.error(error); toast('Не удалось пересчитать прогноз. Попробуйте обновить данные.'); }
    finally { if (runId === state.runId) setLoading(false); }
  }
  function updateCenterHint() {
    const center = state.hints.find(x => x.point === state.points[0]);
    const button = $('city-hint');
    button.hidden = !center;
    if (!center) return;
    const hint = center.hints[0];
    button.textContent = `Центр Петербурга · возможны просветы · ${dayName(hint.date)} · ${windowLabel(hint)} (${hint.source}) ↗`;
    button.onclick = () => {
      map.setView(center.marker.getLatLng(), Math.max(map.getZoom(), 11));
      center.marker.openPopup();
    };
  }
  function renderEmpty(tooLate, incomplete = false) {
    document.querySelector('.result-main').hidden = true;
    const status = $('result-status');
    status.className = 'result-status status-cloudy';
    status.lastElementChild.textContent = state.hints?.length ? 'Фиолетовые точки показывают возможные просветы. Прямого солнца может не быть.'
      : tooLate
      ? `Солнце есть, но по расчёту времени в пути вы не успеваете. Точки отмечены красным.`
      : incomplete ? 'Прогноз неполный. Среди доступных данных подходящих мест нет.'
      : `В радиусе ${state.radius} км нет мест с ${formatDuration(state.minimum)} солнца по выбранным условиям.`;
  }
  function evaluateTrip(item) {
    const arrival = Date.now() + item.route.hours * HOUR;
    for (const day of item.days) {
      const afterArrival = duration(day.windows, arrival);
      const status = arrivalStatus(afterArrival);
      item.sun = { ...day, afterArrival, status };
      if (status !== 'late') break;
    }
  }
  function pointPopup(item) {
    const now = Date.now();
    const dates = selectedDates();
    const days = item.point.days.filter(day => day.set > now && dates.includes(day.date));
    if (item.hints?.length) {
      const hints = possibleBreaks(item.point, dates, now);
      return `<div class="point-popup"><strong>${item.point.name}</strong>
        <div class="popup-day">Возможны просветы · прогноз неуверенный</div>
        <div class="popup-days">${hints.map(d => `<div class="popup-row">${dayName(d.date)} · <b>${windowLabel(d)}</b>
          <div>${d.source === 'ICON' ? 'ICON · около ' + formatDuration(duration(d.windows)) + ' прямого солнца. По ECMWF меньше выбранного минимума.' : 'ECMWF · возможны разрывы в облаках. Прямого солнца может не быть.'}</div></div>`).join('') || 'Интервал закончился'}</div></div>`;
    }
    const hasSun = days.some(day => day.hours.some(h => h.end > now && h.sunlight > 0));
    const reason = days.some(day => day.incomplete) ? 'Прогноз неполный'
      : hasSun ? 'Есть солнечные минуты, но они не проходят выбранные условия.'
      : 'Прямого солнца в оставшиеся часы не ожидается.';
    const rows = days
      .map(day => forecast(day, now)).filter(day => day.windows.length)
      .map(day => {
        const after = item.route && duration(day.windows, now + item.route.hours * HOUR);
        return `<div class="popup-row">${dayName(day.date)} · <b>${windowLabel(day)}</b>
          <div>Солнца в эти часы ≈ ${formatDuration(duration(day.windows))}</div>
          ${item.route ? `<div>${tripLabels[arrivalStatus(after)]} · после приезда ≈ ${formatDuration(after)}</div>` : ''}
          <div>${precipitationLabel(day)}</div>
          <div class="popup-day">${daylight(day)}</div></div>`;
      }).join('');
    const trip = item.route?.method === 'here' ? '<div class=popup-day>Точка старта · ехать не нужно</div>' : item.route ? `<div class="popup-day">${item.route.method === 'formula' ? 'Примерно ' : ''}${Math.round(item.route.distance)} км · ${formatDuration(item.route.hours)}</div>
      ${routeButton(item.point)}` : '';
    return `<div class="point-popup"><strong>${item.point.name}</strong>${trip}
      <div class="popup-days">${rows || reason}</div></div>`;
  }
  function drawMap(scored) {
    state.active = null;
    clearTimeout(state.roadTimer);
    pointsLayer.clearLayers();
    excludedLayer.clearLayers();
    routeLayer.clearLayers();
    radiusLayer.setRadius(state.radius * 1000);
    startMarker.unbindPopup().bindPopup('Точка старта');
    for (const item of scored) {
      const here = atStart(item.point);
      const possible = item.sun.status === 'possible';
      const excluded = item.sun.status === 'cloudy';
      if (here) startMarker.bindPopup(() => pointPopup(item), {maxHeight: 225});
      const size = excluded ? 8 : possible ? 13 : markerDiameter(duration(item.sun.windows));
      const marker = L.marker([item.point.lat, item.point.lon], {
        icon: icon(`sun-marker ${item.sun.status}${here ? ' here' : ''}${item === state.best ? ' best' : ''}`, size),
        title: item.point.name, keyboard: true, zIndexOffset: here && !excluded ? 900 : excluded ? -1000 : 0
      }).bindPopup(() => pointPopup(item), {maxHeight: 225});
      if (!excluded && !possible) {
        marker.on('popupopen', () => showRoute(item));
        marker.on('popupclose', () => {
          if (state.active === item) showRoute(state.best);
        });
      }
      marker.addTo(excluded ? excludedLayer : pointsLayer);
      item.marker = marker;
      marker.forecastItem = item;
    }
    updateVisibility();
    showRoute(state.best);
    showRadius();
  }
  function showRoute(item) {
    if (item && state.active === item) return;
    clearTimeout(state.roadTimer);
    const previous = state.active;
    if (previous) {
      previous.marker.unbindTooltip().setZIndexOffset(atStart(previous.point) ? 900 : 0);
      previous.marker.getElement()?.firstElementChild.classList.remove('best');
    }
    state.active = item;
    routeLayer.clearLayers();
    if (!item) {
      if (previous) renderEmpty(true);
      return;
    }
    item.marker.setZIndexOffset(1000);
    item.marker.getElement()?.firstElementChild.classList.add('best');
    if (item === state.best) {
      item.marker.bindTooltip(item.point.name, { permanent: true, direction: 'top', offset: [0,-18], className: 'best-label' });
    }
    renderResult(item);
    if (item.route.method === 'here') return;
    const key = routeKey(item.point);
    const cached = roads.get(key);
    const direct = [[state.start.lat, state.start.lon], [item.point.lat, item.point.lon]];
    const line = L.polyline(cached?.path || direct, {
      color: '#da7200', weight: 4, dashArray: cached?.path ? null : '6 6', interactive: false
    }).addTo(routeLayer);
    if (!cached?.path) state.roadTimer = setTimeout(() => drawRoad(item, line, key), 350);
  }
  async function drawRoad(item, line, key) {
    const entry = roads.get(key) || {};
    roads.set(key, entry);
    if (entry.retryAt > Date.now()) return;
    entry.pending ??= osrm(`https://router.project-osrm.org/route/v1/driving/${key}?overview=simplified&geometries=geojson`,
      () => state.active && routeKey(state.active.point) === key && roads.get(key) === entry)
      .then(data => {
        if (!data) return;
        const road = data.routes[0];
        entry.path = road.geometry.coordinates.map(([lon,lat]) => [lat,lon]);
        entry.route = {method: 'osrm', distance: road.distance / 1000, hours: road.duration * 1.15 / 3600};
      }).catch(() => { entry.retryAt = Date.now() + 60000; })
      .finally(() => { delete entry.pending; });
    await entry.pending;
    if (state.active !== item || !routeLayer.hasLayer(line) || !entry.path) return;
    line.setLatLngs(entry.path).setStyle({dashArray: null});
    item.route = entry.route;
    evaluateTrip(item);
    const dot = item.marker.getElement().firstElementChild;
    dot.classList.remove('success','warning','late');
    dot.classList.add(item.sun.status);
    dot.style.setProperty('--diameter', markerDiameter(duration(item.sun.windows)) + 'px');
    updateLegend();
    renderResult(item);
    if (item.marker.isPopupOpen()) item.marker.setPopupContent(() => pointPopup(item));
  }
  function showRadius() {
    const bounds = radiusLayer.getBounds().extend([state.start.lat,state.start.lon]);
    const bottom = 44;
    map.fitBounds(bounds, { paddingTopLeft: [24,48], paddingBottomRight: [24,bottom], animate: false });
  }
  function formatDuration(hours) { const minutes = Math.round(hours * 60), h = Math.floor(minutes / 60), m = minutes % 60; return h ? `${h} ч${m ? ` ${m} мин` : ''}` : `${m} мин`; }
  function renderResult(best) {
    const { sun, point, route } = best;
    const name = point.name;
    document.querySelector('.result-main').hidden = false;

    document.querySelector('.destination-block .eyebrow').textContent = best === state.best ? 'Лучшая точка' : 'Выбранная точка';
    $('result-place').textContent = name;
    $('result-date').textContent = state.horizon === 'today' ? 'Сегодня' : dayName(sun.date);
    $('result-trip').textContent = formatDuration(route.hours);
    $('trip-distance').textContent = `${route.method === 'formula' ? '≈ ' : ''}${Math.round(route.distance)} км`;
    const note = $('routing-note');
    note.classList.toggle('formula', route.method === 'formula');
    if (route.method === 'here') {
      $('result-trip').textContent = 'На месте';
      $('trip-distance').textContent = '';
    }
    note.textContent = route.method === 'here' ? 'Точка старта' : route.method === 'osrm' ? 'По дорогам · OSRM' : 'Оценка по формуле';
    $('result-sun').textContent = windowLabel(sun).replaceAll(', ', '\n');
    $('result-daylight').textContent = `↑ ${formatTime(sun.rise)}  ↓ ${formatTime(sun.set)} МСК`;
    $('result-precipitation').textContent = precipitationLabel(sun);
    $('result-daylight').title = daylight(sun);
    $('result-daylight').setAttribute('aria-label', daylight(sun));
    $('result-after').textContent = `Солнца ≈ ${formatDuration(duration(sun.windows))}`;
    const status = $('result-status'), label = status.querySelector('span:last-child');
    status.className = `result-status status-${sun.status}`;
    label.textContent = route.method === 'here' ? `На старте ожидается около ${formatDuration(sun.afterArrival)} солнца` : sun.status === 'late'
      ? 'После приезда останется меньше 6 минут солнца'
      : `Если выехать сейчас, застанете около ${formatDuration(sun.afterArrival)} солнца`;

  }
  async function updateLocation() {
    if (state.useLocation) {
      state.start = { ...CITY };
      state.useLocation = false;
      applyStart();
      return;
    }
    $('locate-button').disabled = true;
    $('start-source').textContent = 'Ищем вас…';
    try {
      const pos = await new Promise((resolve, reject) => {
        const timer = setTimeout(reject, 10000);
        navigator.geolocation.getCurrentPosition(
          position => { clearTimeout(timer); resolve(position); },
          error => { clearTimeout(timer); reject(error); },
          { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
        );
      });
      state.start = { lat: pos.coords.latitude, lon: pos.coords.longitude };
      state.useLocation = true;
    } catch {
      toast('Геопозиция недоступна. Старт из центра СПб.');
    } finally {
      $('locate-button').disabled = false;
    }
    applyStart();
  }
  function applyStart() {
    const button = $('locate-button');
    const label = state.useLocation ? 'Старт от вас' : 'Старт из центра СПб';
    button.title = state.useLocation ? 'Вернуть старт в центр СПб' : 'Начать маршрут от моего местоположения';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(state.useLocation));
    $('start-source').textContent = label;
    startMarker.setLatLng([state.start.lat, state.start.lon]).setPopupContent(label);
    if (state.weatherLoaded) recalculate(true);
  }
  async function refresh() {
    const refreshId = ++state.refreshId; ++state.runId; setLoading(true, 'Загружаем погоду и маршруты…'); $('refresh-button').disabled = true;
    try {
      await fetchWeather(); if (refreshId !== state.refreshId) return;
      roads.clear(); state.lastUpdated = new Date(); $('updated-at').textContent = `Обновлено в ${formatTime(state.lastUpdated)}`;
      await recalculate(false);
    } catch (error) { console.error(error); if (!state.weatherLoaded) $('updated-at').textContent = 'Ошибка загрузки'; toast('Не удалось загрузить прогноз. Проверьте соединение и попробуйте снова.'); $('result-place').textContent = 'Прогноз временно недоступен'; }
    finally { if (refreshId === state.refreshId) { setLoading(false); $('refresh-button').disabled = false; } }
  }
  function updateTime() {
    if (!state.weatherLoaded || document.hidden || $('refresh-button').disabled) return;
    if (localDateKey(state.lastUpdated) !== localDateKey(new Date())) return refresh();
    const now = Date.now();
    excludedLayer.eachLayer(marker => {
      if (marker.isPopupOpen()) marker.setPopupContent(() => pointPopup(marker.forecastItem));
    });
    for (const marker of pointsLayer.getLayers()) {
      const item = marker.forecastItem;
      if (item.hints.length) {
        const hints = possibleBreaks(item.point, selectedDates(), now);
        if (hints.length !== item.hints.length || hints[0]?.source !== item.hints[0].source) return recalculate(false);
        if (marker.isPopupOpen()) marker.setPopupContent(() => pointPopup(item));
        if (item.point === state.points[0]) {
          item.hints = hints;
          updateCenterHint();
        }
        continue;
      }
      const day = forecast(item.sun, now);
      const afterArrival = duration(day.windows, now + item.route.hours * HOUR);
      if (duration(day.windows) < state.minimum || arrivalStatus(afterArrival) !== item.sun.status) return recalculate(false);
      marker.getElement()?.firstElementChild.style.setProperty('--diameter', markerDiameter(duration(day.windows)) + 'px');
      item.sun = { ...item.sun, windows: day.windows, afterArrival };
      if (item === state.active) renderResult(item);
      if (marker.isPopupOpen()) marker.setPopupContent(() => pointPopup(item));
    }
  }
  setInterval(updateTime, 60000);
  document.addEventListener('visibilitychange', updateTime);
  $('refresh-button').addEventListener('click', refresh);
  $('locate-button').addEventListener('click', updateLocation);
  document.querySelectorAll('[data-horizon]').forEach(button => button.addEventListener('click', () => { document.querySelectorAll('[data-horizon]').forEach(b => b.classList.remove('is-active')); button.classList.add('is-active'); state.horizon = button.dataset.horizon; recalculate(true); }));
  $('radius-range').addEventListener('input', event => { state.radius = Number(event.target.value); $('radius-value').textContent = `${state.radius} км`; });
  $('radius-range').addEventListener('change', () => recalculate(true));
  document.querySelectorAll('[data-mode]').forEach(button => button.addEventListener('click', () => {
    state.mode = button.dataset.mode;
    document.querySelectorAll('[data-mode]').forEach(b => {
      b.classList.toggle('is-active', b === button);
      b.setAttribute('aria-pressed', String(b === button));
    });
    recalculate();
  }));
  $('show-all').addEventListener('change', updateVisibility);
  $('minimum').addEventListener('input', event => {
    state.minimum = minimumOptions[event.target.value];
    const label = formatDuration(state.minimum);
    $('minimum-value').textContent = label;
    event.target.setAttribute('aria-valuetext', label);
  });
  $('minimum').addEventListener('change', () => recalculate(true));
  $('zoom-in').addEventListener('click', () => map.zoomIn()); $('zoom-out').addEventListener('click', () => map.zoomOut());
  $('map-home').addEventListener('click', showRadius);
  $('grid-count').textContent = `${state.points.length} точек в сетке`;
  map.setView([CITY.lat, CITY.lon], 7);
  $('catalog-total').textContent = state.points.length;
  $('help-open').addEventListener('click', () => {
    $('help').showModal();
    $('help').scrollTop = 0;
  });
  refresh();
})();
