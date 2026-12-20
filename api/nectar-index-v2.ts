import { applyCors, getAuthedUser, getBearerToken, createRateLimiter, getClientIp, isNectarAuthGraceActive, sendUpdateRequired } from './_lib.js';
import { fetchMultiBands } from './_bands-fetcher.js';
import { runV2Pipeline, Phase, WeatherDay } from './_nectar-v2-engine.js';
import { fetchFirstOk } from './_lib.js';
import {
  loadReadings, saveReadings, planFetch, mergeReadings,
  planPastSeason, isPastSeasonFinal, sliceReadings, CURRENT_SEASON,
} from './_nectar-readings.js';

// Anonymous nectar calls are only possible during the auth grace window (see
// _lib). Rate-limit them to blunt scripted abuse of the paid Earth Engine /
// weather work while old app builds age out.
const nectarLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 20 });

// Open-Meteo response shapes
interface OMDaily {
  time: string[];
  temperature_2m_max: (number | null)[];
  temperature_2m_min: (number | null)[];
}
interface OMHourly {
  time: string[];
  dew_point_2m: (number | null)[];
}

interface WeatherV2Result {
  days: Record<string, WeatherDay>;
  /** Which host supplied the recent/forecast window (outage diagnostics). */
  forecast_source: 'primary' | 'auxiliary' | 'none';
  archive_ok: boolean;
}

async function fetchWeatherV2(
  lat: number,
  lng: number,
  startDate: string,
  endDate: string
): Promise<WeatherV2Result> {
  const today = new Date();
  const todayStr = today.toISOString().slice(0, 10);
  // A historical window ends before today, and then there is no "recent" window to
  // fetch: the archive covers the whole span and the forecast call would drag data
  // from the present into a past season. Detected by the end date, not by a flag.
  const isHistorical = endDate < todayStr;
  const archiveEnd = isHistorical
    ? endDate
    : new Date(today.getTime() - 3 * 86_400_000).toISOString().slice(0, 10);
  const recentStart = new Date(today.getTime() - 10 * 86_400_000).toISOString().slice(0, 10);

  const base = `latitude=${lat}&longitude=${lng}&temperature_unit=fahrenheit&timezone=auto`;
  const dailyVars = 'daily=temperature_2m_max,temperature_2m_min';
  const hourlyVars = 'hourly=dew_point_2m&temperature_unit=fahrenheit';

  const map: Record<string, { tmax: number | null; tmin: number | null; _ds: number; _dn: number }> = {};
  const ensure = (d: string) => { if (!map[d]) map[d] = { tmax: null, tmin: null, _ds: 0, _dn: 0 }; return map[d]; };

  function absorbDaily(daily: OMDaily | null) {
    if (!daily?.time) return;
    for (let i = 0; i < daily.time.length; i++) {
      const e = ensure(daily.time[i]);
      if (daily.temperature_2m_max[i] != null) e.tmax = daily.temperature_2m_max[i];
      if (daily.temperature_2m_min[i] != null) e.tmin = daily.temperature_2m_min[i];
    }
  }
  function absorbHourlyDew(hourly: OMHourly | null) {
    if (!hourly?.time) return;
    for (let i = 0; i < hourly.time.length; i++) {
      const dp = hourly.dew_point_2m[i];
      if (dp == null) continue;
      const d = hourly.time[i].slice(0, 10);
      const e = ensure(d);
      e._ds += dp; e._dn++;
    }
  }

  const archiveUrl = `https://archive-api.open-meteo.com/v1/archive?${base}&start_date=${startDate}&end_date=${archiveEnd}&${dailyVars}&${hourlyVars}`;
  // Recent window: primary Forecast API, then Open-Meteo's separately-hosted
  // auxiliary Historical Forecast API (same request/response shape, same model
  // data, hours-stale at worst). Proven necessary 2026-07-03 when the primary
  // went down while the auxiliary stayed at 100% uptime.
  const forecastPath = `/v1/forecast?${base}&start_date=${recentStart}&end_date=${endDate}&${dailyVars}&${hourlyVars}`;
  const forecastCandidates = [
    `https://api.open-meteo.com${forecastPath}`,
    `https://historical-forecast-api.open-meteo.com${forecastPath}`,
  ];

  // fetchFirstOk never rejects — a dead host degrades the data instead of
  // killing the whole request (the old Promise.all([fetch, fetch]) did).
  const [arch, fc] = await Promise.all([
    fetchFirstOk([archiveUrl], 12_000),
    isHistorical ? Promise.resolve(null) : fetchFirstOk(forecastCandidates, 8_000),
  ]);

  if (arch) {
    const j = await arch.res.json();
    absorbDaily(j.daily ?? null);
    absorbHourlyDew(j.hourly ?? null);
  }
  if (fc) {
    const j = await fc.res.json();
    absorbDaily(j.daily ?? null);
    absorbHourlyDew(j.hourly ?? null);
  }

  const out: Record<string, WeatherDay> = {};
  for (const [d, e] of Object.entries(map)) {
    if (e.tmax == null || e.tmin == null) continue;
    out[d] = {
      tmax: e.tmax,
      tmin: e.tmin,
      dew:  e._dn ? +(e._ds / e._dn).toFixed(2) : null,
    };
  }
  return {
    days: out,
    forecast_source: fc ? (fc.url.includes('historical-forecast') ? 'auxiliary' : 'primary') : 'none',
    archive_ok: !!arch,
  };
}

function phaseToStatus(phase: Phase): 'Trending Up' | 'In Flow' | 'Trending Down' | 'Dearth' {
  switch (phase) {
    case 'TRENDING_UP':   return 'Trending Up';
    case 'IN_FLOW':       return 'In Flow';
    case 'TRENDING_DOWN': return 'Trending Down';
    case 'DEARTH':
    default:              return 'Dearth';
  }
}

// The advice text was removed 2026-08-28. Ron: "I think its spotty at best. Too many
// variables. Many of which are not even on the chart." A phase and a direction are what
// this data supports; what to DO about them depends on the colony, the climate and the
// beekeeper's own practice, none of which the index can see.

export default async function handler(req: any, res: any) {
  if (applyCors(req, res)) return;
  if (req.method !== 'GET') { res.status(405).json({ error: 'Method not allowed' }); return; }

  // Every request here triggers paid Earth Engine + weather work, so only
  // signed-in users may call it. GET request — the token rides the header.
  const auth = await getAuthedUser(getBearerToken(req));
  if (!auth) {
    // During the temporary grace window, let already-installed app builds
    // (which don't yet send a token) through, but rate-limit those anonymous
    // calls to blunt abuse. Once the window closes, tell them to update.
    if (!isNectarAuthGraceActive()) {
      sendUpdateRequired(res);
      return;
    }
    if (nectarLimiter(getClientIp(req))) {
      res.status(429).json({ error: 'Too many requests. Please wait a moment and try again.' });
      return;
    }
  }

  const { lat: latRaw, lng: lngRaw, alpha: alphaRaw, rateLag: rateLagRaw, dwell: dwellRaw, year: yearRaw, apiary: apiaryRaw } = req.query;
  if (!latRaw || !lngRaw) {
    res.status(400).json({ error: 'lat and lng are required' });
    return;
  }
  const lat = parseFloat(latRaw);
  const lng = parseFloat(lngRaw);
  if (isNaN(lat) || isNaN(lng)) {
    res.status(400).json({ error: 'lat and lng must be valid numbers' });
    return;
  }

  // Optional param overrides for tester experimentation
  const paramOverrides: Record<string, number> = {};
  if (alphaRaw)   { const v = parseFloat(alphaRaw);   if (!isNaN(v) && v > 0 && v < 1)  paramOverrides.alpha   = v; }
  if (rateLagRaw) { const v = parseInt(rateLagRaw);   if (!isNaN(v) && v > 0 && v <= 90) paramOverrides.rateLag = v; }
  if (dwellRaw)   { const v = parseInt(dwellRaw);     if (!isNaN(v) && v > 0 && v <= 30) paramOverrides.dwell   = v; }
  const hasOverrides = Object.keys(paramOverrides).length > 0;

  try {
    // Rolling FIVE-year comparative window: 1 January of five years ago through today.
    //
    // Five, not three, because of the SPREAD rather than the average. Three similar
    // seasons gave a standard deviation of 0.06 where the true spread is nearer 0.21,
    // which made an ordinary year read as a five-sigma collapse. Three samples cannot
    // estimate a spread, and the difference and season-to-date charts are only as
    // honest as the normal they are measured against — a running total amplifies a
    // thin baseline rather than averaging it away. Widened 2026-09-20; the reasoning
    // is from the 2026-08-22 review, where this was written and never shipped.
    //
    // It is a rolling window on purpose: hardcoding a start year made the window, the
    // Earth Engine query and the response payload grow without bound every year.
    // REVIEW MODE (?year=YYYY). Replays a past season as though it were the current
    // one: that year plus the five before it, ending on 31 December instead of today.
    // The client needs no special handling — it already treats the LATEST year in the
    // payload as "current", so the charts, the baseline label and the season-to-date
    // total all follow from the window alone.
    //
    // Built for Ron to check the index against seasons he actually remembers, which is
    // the validation the project has no other source for. Earliest usable year is
    // bounded by Sentinel-2, not by us: dense coverage starts around 2017, so a year
    // needing five prior years cannot reach further back than about 2022.
    const thisYear = new Date().getFullYear();
    const reviewYear = (() => {
      if (!yearRaw) return null;
      const y = parseInt(String(yearRaw), 10);
      if (isNaN(y) || y < 2022 || y >= thisYear) return null;
      return y;
    })();

    const anchorYear = reviewYear ?? thisYear;
    const startDate = `${anchorYear - 5}-01-01`;
    const endDate = reviewYear
      ? `${reviewYear}-12-31`
      : new Date().toISOString().slice(0, 10);

    // Per-phase timing so a slow load can be diagnosed. Only meaningful on a
    // fresh (cache-bypassing) request — a CDN hit returns these numbers from the
    // original computation, not the current call. Earth Engine and weather run
    // in parallel, so each is timed independently to see which one dominates.
    const t0 = Date.now();
    const timed = async <T>(fn: () => Promise<T>): Promise<[T, number]> => {
      const s = Date.now();
      const r = await fn();
      return [r, Date.now() - s];
    };

    // SAVED READINGS (supabase/migrations/0014 + 0015, api/_nectar-readings.ts),
    // for a signed-in user with an apiary named. Anonymous calls fetch in full.
    //  - This season (row season 0): everything older than three weeks comes from
    //    the saved copy and only the recent stretch is fetched.
    //  - A past season (?year=YYYY, row season = that year): its readings never
    //    change, so once saved it is served with no fetch at all. It is saved only
    //    once final (three weeks after 31 December) and with a complete archive.
    const apiaryId = typeof apiaryRaw === 'string' && apiaryRaw.length > 0 && apiaryRaw.length <= 100
      ? apiaryRaw : null;
    const useSaved = !!auth && !!apiaryId;
    const season = reviewYear ?? CURRENT_SEASON;
    const savedStart = Date.now();
    const saved = useSaved ? await loadReadings(auth!.supabase, apiaryId!, season) : null;
    const savedReadMs = Date.now() - savedStart;
    const pastPlan = useSaved && reviewYear ? planPastSeason(saved, lat, lng, startDate, endDate) : null;
    const plan = useSaved && !reviewYear ? planFetch(saved, lat, lng, startDate) : null;
    const fetchFrom = plan?.fetchFrom ?? startDate;
    const fromSaved = pastPlan?.mode === 'saved' && !!saved;

    const [[fetched, earthEngineMs], [weather, weatherMs]] = fromSaved
      ? [[{ records: [], passDates: [] }, 0], [{ days: {}, forecast_source: 'none', archive_ok: true }, 0]] as
          [[Awaited<ReturnType<typeof fetchMultiBands>>, number], [WeatherV2Result, number]]
      : await Promise.all([
          timed(() => fetchMultiBands(lat, lng, fetchFrom, endDate)),
          timed(() => fetchWeatherV2(lat, lng, fetchFrom, endDate)),
        ]);

    let bands = fetched.records;
    let passDates = fetched.passDates;
    let weatherDays = weather.days;
    let savedWrite: 'saved' | 'failed' | 'skipped' = 'skipped';
    let savedWriteMs = 0;
    const save = async () => {
      const ws = Date.now();
      const ok = await saveReadings(auth!.supabase, auth!.user.id, apiaryId!, season, {
        builtLat: lat, builtLon: lng,
        coveredFrom: startDate, fetchedThrough: endDate,
        scenes: bands, passDates, weather: weatherDays,
      });
      savedWriteMs = Date.now() - ws;
      savedWrite = ok ? 'saved' : 'failed';
    };
    if (fromSaved) {
      const sliced = sliceReadings(saved!, startDate, endDate);
      bands = sliced.scenes;
      passDates = sliced.passDates;
      weatherDays = sliced.weather;
    } else if (pastPlan) {
      // A full fetch of a past season. A failed weather archive or Earth Engine
      // result would save a hole for good; skip it and let the next load try again.
      const today = new Date().toISOString().slice(0, 10);
      if (weather.archive_ok && bands.length > 0 && isPastSeasonFinal(endDate, today)) await save();
    } else if (plan) {
      const merged = plan.mode === 'recent' && saved
        ? mergeReadings(saved, { scenes: bands, passDates, weather: weatherDays }, fetchFrom, startDate)
        : { scenes: bands, passDates, weather: weatherDays };
      bands = merged.scenes;
      passDates = merged.passDates;
      weatherDays = merged.weather;
      // A full fetch whose weather archive failed would save a hole; skip it and
      // let the next load try again.
      if (plan.mode === 'recent' || weather.archive_ok) await save();
    }

    if (bands.length === 0) {
      throw new Error('Earth Engine returned no vegetation data for this location.');
    }

    const pipeStart = Date.now();
    // Three dates, and the difference between them is the point.
    //
    //   last_pass  the satellite most recently flew over this yard
    //   last_image the most recent pass that produced usable numbers
    //   next_pass  when it comes back
    //
    // The overflight is orbital and happens whatever the weather, so next_pass
    // is projected from the yard's OWN observed pass rhythm — Sentinel-2's
    // revisit is every few days but varies with latitude and swath overlap, so
    // the local record beats a published figure. Clamped to the 2-10 day range
    // the constellation can deliver.
    //
    // Whether that pass yields anything is a different question, which is why
    // the client says so plainly rather than implying fresh data is guaranteed.
    const lastPass = passDates.length ? passDates[passDates.length - 1] : null;
    const lastImage = bands.length ? bands[bands.length - 1].date : null;

    let nextPass: string | null = null;
    if (passDates.length >= 4 && lastPass) {
      const recent = passDates.slice(-8);
      const gaps: number[] = [];
      for (let i = 1; i < recent.length; i++) {
        const days = Math.round(
          (Date.parse(recent[i] + 'T00:00:00Z') - Date.parse(recent[i - 1] + 'T00:00:00Z')) / 86_400_000
        );
        if (days > 0) gaps.push(days);
      }
      if (gaps.length) {
        gaps.sort((a, b) => a - b);
        const median = gaps[Math.floor(gaps.length / 2)];
        const step = Math.min(10, Math.max(2, median));
        const next = new Date(Date.parse(lastPass + 'T00:00:00Z') + step * 86_400_000);
        nextPass = next.toISOString().slice(0, 10);
      }
    }

    const result = runV2Pipeline(bands, weatherDays, lat, paramOverrides, reviewYear ? endDate : undefined);
    const pipelineMs = Date.now() - pipeStart;
    const serverTotalMs = Date.now() - t0;

    const N = result.dates.length;
    if (N === 0) throw new Error('V2 pipeline produced no output.');

    const li = N - 1;
    const latestEwma = result.idxEwma[li];
    const latestPhase = result.phases[li];
    const latestSlope = result.slopeArr[li] ?? 0;
    const nfi = Math.round(latestEwma * 100);
    const trend_direction: 'rising' | 'falling' | 'flat' =
      latestSlope > 0.002 ? 'rising' : latestSlope < -0.002 ? 'falling' : 'flat';

    // Skip cache when params are being tuned so each combination is fresh.
    // `private` (browser-only): a shared CDN cache would serve stored responses
    // without ever seeing the sign-in check above.
    if (req.method === 'GET' && !hasOverrides) {
      res.setHeader('Cache-Control', 'private, max-age=3600, stale-while-revalidate=600');
    }

    res.status(200).json({
      nfi,
      phase: latestPhase,
      status: phaseToStatus(latestPhase),
      trend_direction,
      slope: latestSlope,
      v2: result.latest,
      full_history: result.history,
      satellite: {
        last_pass: lastPass,
        last_image: lastImage,
        next_pass: nextPass,
        pass_count: passDates.length,
        image_count: bands.length,
      },
      _timing: {
        earth_engine_ms: earthEngineMs,
        weather_ms: weatherMs,
        pipeline_ms: pipelineMs,
        server_total_ms: serverTotalMs,
        satellite_observations: bands.length,
        // How the readings were gathered: 'recent' (saved copy + last three
        // weeks), 'saved' (a past season, no fetch), 'full' (with why), or 'off'
        // (anonymous / no apiary).
        readings: pastPlan
          ? (pastPlan.mode === 'saved' ? 'saved' : `full:${pastPlan.reason}`)
          : plan ? (plan.mode === 'full' ? `full:${plan.reason}` : 'recent') : 'off',
        fetched_from: fetchFrom,
        saved_read_ms: savedReadMs,
        saved_write_ms: savedWriteMs,
        saved_write: savedWrite,
      },
      // Which weather host served the recent window: 'primary' (Forecast API),
      // 'auxiliary' (Historical Forecast failover), or 'none' (both down —
      // computed from archive data only).
      weather_status: {
        forecast_source: weather.forecast_source,
        archive_ok: weather.archive_ok,
      },
      _debug: { satellite_observations: bands.length, daily_points: N, params: hasOverrides ? paramOverrides : undefined },
    });
  } catch (error: any) {
    console.error('Nectar V2 error:', error);
    res.status(500).json({ error: 'Failed to calculate V2 Nectar Flow Index: ' + (error.message ?? 'Unknown error') });
  }
}
