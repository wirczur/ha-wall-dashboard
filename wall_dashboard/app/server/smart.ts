// "Smart" data for the panel: weather forecast for the outfit widget, and trips (calendar events with a place
// + travel time from Waze) for the departures widget. Both cached so many tablets don't hammer HA / Waze.
import fs from 'node:fs';
import path from 'node:path';
import type { HaClient } from './ha.js';
import { log } from './log.js';
import { DATA_DIR } from './store.js';

const err = (msg: string, status = 502) => Object.assign(new Error(msg), { status });

// ---------------------------------------------------------------- weather.get_forecasts
const fcCache = new Map<string, { at: number; data: unknown }>();
export async function forecast(ha: HaClient, entity: string) {
  if (!/^weather\.[a-z0-9_]+$/.test(entity)) throw err('To nie jest encja pogody', 400);
  const hit = fcCache.get(entity);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.data;
  let out: { type: string; forecast: any[] } | null = null;
  let lastErr = '';
  // hourly is best for "what to wear"; some integrations only have daily / twice daily
  for (const type of ['hourly', 'twice_daily', 'daily']) {
    try {
      const r: any = await ha.cmd({ type: 'call_service', domain: 'weather', service: 'get_forecasts', target: { entity_id: entity }, service_data: { type }, return_response: true });
      const list = r?.response?.[entity]?.forecast;
      if (Array.isArray(list) && list.length) { out = { type, forecast: list.slice(0, 72) }; break; }
    } catch (e: any) { lastErr = e?.message ?? String(e); }
  }
  if (!out) {
    const s = ha.states.get(entity);
    if (!s) throw err(`Nie ma encji ${entity}${lastErr ? ' (' + lastErr + ')' : ''}`, 404);
    out = { type: 'none', forecast: [] }; // the widget falls back to the current state
  }
  fcCache.set(entity, { at: Date.now(), data: out });
  return out;
}

// ---------------------------------------------------------------- trips: calendar + Waze
export interface TripQuery {
  calendars: { entity: string; person?: string }[];
  origin: string; buffer: number; hours: number; region: string;
  avoidTolls: boolean; skip: string[];
}
export interface Trip {
  calendar: string; summary: string; location: string; start: string; end: string;
  /** minutes of driving (Waze), null = unknown */
  travel: number | null; km?: number; route?: string;
  /** ISO time to leave = start − travel − buffer */
  leave?: string; from: string; fromName?: string; error?: string; checkedAt?: number;
}

interface WazeRes { at: number; minutes: number; km?: number; route?: string; error?: string }
const wazeCache = new Map<string, WazeRes>();
let wazeMissing = 0;
/** Waze limits ~100 requests / 2 h per IP (shared with your own Waze sensors): stay well below */
const WAZE_BUDGET = 36, WAZE_WINDOW = 2 * 3600_000;
const wazeCalls: number[] = [];
let wazeBlockedUntil = 0;
/** last driving time per route – the guess for the next time_delta, so usually one call per trip */
const lastDur = new Map<string, number>();
const WAZE_MISSING = 'Brak integracji Waze Travel Time w HA (Ustawienia → Urządzenia i usługi → Dodaj → Waze Travel Time)';
/** an older answer for the same route (any departure time) when the budget is used up */
function stale(origin: string, destination: string): WazeRes | undefined {
  let best: WazeRes | undefined;
  for (const [k, v] of wazeCache) if (k.startsWith(origin + '|' + destination + '|') && isFinite(v.minutes) && (!best || v.at > best.at)) best = v;
  return best;
}

// ---------------------------------------------------------------- address → coordinates
// Since Nov 2026 Waze answers addresses with "400 Bad Request" – only coordinates / zones work. Calendar places are
// addresses, so they are looked up in OpenStreetMap (Nominatim: free, max 1 request/s) and remembered on disk.
const GEO_FILE = path.join(DATA_DIR, 'geocode-cache.json');
let geo: Record<string, { lat: number; lon: number; name?: string } | { miss: number }> = {};
try { geo = JSON.parse(fs.readFileSync(GEO_FILE, 'utf8')); } catch { /* first run */ }
let geoLast = 0;
const geoSave = () => { try { fs.writeFileSync(GEO_FILE, JSON.stringify(geo)); } catch (e: any) { log.warn('Nie zapisano cache adresów: ' + e.message); } };

/** "51.1, 17.03" / a zone name ("Praca") / an address → something Waze accepts */
async function wazePlace(ha: HaClient, text: string): Promise<{ place?: string; error?: string }> {
  const t = text.trim().replace(/\s+/g, ' ');
  const c = /^(-?\d{1,2}\.\d+)\s*[,; ]\s*(-?\d{1,3}\.\d+)$/.exec(t);
  if (c) return { place: `${c[1]},${c[2]}` };
  if (/^(zone|person|device_tracker)\.[a-z0-9_]+$/.test(t)) return { place: t };
  // an HA zone with this name ("Praca", "Szkoła") – exact place you set yourself
  for (const st of ha.states.values()) if (st.entity_id.startsWith('zone.') && String(st.attributes.friendly_name ?? '').toLowerCase() === t.toLowerCase()) return { place: st.entity_id };
  const key = t.toLowerCase();
  const hit = geo[key];
  if (hit && 'lat' in hit) return { place: `${hit.lat},${hit.lon}` };
  if (hit && 'miss' in hit && Date.now() - hit.miss < 24 * 3600_000) return { error: 'Nie znalazłem adresu na mapie – wpisz pełny adres albo współrzędne' };
  // Nominatim: one request per second, an identifying User-Agent; results biased to the area around home
  const wait = geoLast + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  geoLast = Date.now();
  const home = ha.states.get('zone.home')?.attributes;
  const tries = [t, t.split(',').slice(1).join(',').trim()].filter((x, i) => x && (i === 0 || x.length > 5)); // "Gabinet X, ul. Y 5, Miasto" → also without the name
  for (const qs of tries) {
    const u = new URL(process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org/search');
    u.searchParams.set('q', qs); u.searchParams.set('format', 'jsonv2'); u.searchParams.set('limit', '1'); u.searchParams.set('accept-language', 'pl');
    if (typeof home?.latitude === 'number') { const la = home.latitude, lo = home.longitude; u.searchParams.set('viewbox', [lo - 1.5, la + 1, lo + 1.5, la - 1].map((v) => v.toFixed(4)).join(',')); }
    try {
      const r = await fetch(u, { headers: { 'User-Agent': 'ha-wall-dashboard (Home Assistant add-on)' }, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) return { error: `Wyszukiwarka adresów odpowiedziała ${r.status}` };
      const j: any[] = await r.json() as any[];
      if (j[0]?.lat) {
        geo[key] = { lat: Number(Number(j[0].lat).toFixed(6)), lon: Number(Number(j[0].lon).toFixed(6)), name: String(j[0].display_name ?? '').slice(0, 120) };
        geoSave();
        return { place: `${(geo[key] as any).lat},${(geo[key] as any).lon}` };
      }
    } catch (e: any) { return { error: 'Brak połączenia z wyszukiwarką adresów (' + e.message + ')' }; }
    if (tries.length > 1) await new Promise((r) => setTimeout(r, 1100));
  }
  geo[key] = { miss: Date.now() }; geoSave();
  return { error: 'Nie znalazłem adresu na mapie – wpisz pełny adres albo współrzędne' };
}

function coords(ha: HaClient, entity: string): { latitude: number; longitude: number } | undefined {
  const a = ha.states.get(entity)?.attributes;
  return a && typeof a.latitude === 'number' && typeof a.longitude === 'number' ? { latitude: a.latitude, longitude: a.longitude } : undefined;
}

async function waze(ha: HaClient, origin: string, destination: string, inMin: number, q: TripQuery): Promise<WazeRes> {
  // future traffic: Waze "time_delta" in whole minutes from now; recheck often when it gets close
  const delta = Math.max(0, Math.round(inMin / 10) * 10);
  const key = [origin, destination, delta, q.region, q.avoidTolls].join('|');
  const ttl = inMin < 60 ? 10 * 60_000 : inMin < 180 ? 20 * 60_000 : 45 * 60_000;
  const hit = wazeCache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit;
  if (Date.now() - wazeMissing < 10 * 60_000) throw err(WAZE_MISSING);
  const now = Date.now();
  while (wazeCalls.length && now - wazeCalls[0] > WAZE_WINDOW) wazeCalls.shift();
  if (now < wazeBlockedUntil || wazeCalls.length >= WAZE_BUDGET) {
    const old = hit && isFinite(hit.minutes) ? hit : stale(origin, destination);
    if (old) return old;
    throw err(now < wazeBlockedUntil ? 'Waze chwilowo odrzuca zapytania (limit) – spróbuję za kilkanaście minut' : 'Limit zapytań do Waze na 2 h – spróbuję za chwilę');
  }
  wazeCalls.push(now);
  let r: any;
  try {
    r = await ha.cmd({
      type: 'call_service', domain: 'waze_travel_time', service: 'get_travel_times', return_response: true,
      service_data: {
        origin, destination, region: q.region, units: 'metric', vehicle_type: 'car', realtime: delta === 0,
        avoid_toll_roads: q.avoidTolls,
        ...(delta ? { time_delta: { hours: Math.floor(delta / 60), minutes: delta % 60, seconds: 0 } } : {}),
      }
    });
  } catch (e: any) {
    const m = String(e?.message ?? e);
    if (/not found|unknown service|nie znaleziono|service_not_found|Service .* not found/i.test(m) && !/route/i.test(m)) { wazeMissing = Date.now(); throw err(WAZE_MISSING); }
    if (/\b(403|429|410)\b|forbidden|too many/i.test(m)) {
      wazeBlockedUntil = Date.now() + 30 * 60_000;
      log.warn(`Waze odrzucił zapytanie (${m.slice(0, 120)}) – przerwa 30 min`);
      const old = stale(origin, destination);
      if (old) return old;
      throw err('Waze chwilowo odrzuca zapytania (limit) – spróbuję za 30 min');
    }
    const v: WazeRes = { at: Date.now(), minutes: NaN, error: /route|address|geocod|not.?found/i.test(m) ? 'Waze nie znalazł trasy / adresu' : m };
    wazeCache.set(key, v);
    return v;
  }
  const routes: any[] = r?.response?.routes ?? [];
  const best = routes.filter((x) => typeof x?.duration === 'number').sort((a, b) => a.duration - b.duration)[0];
  const v: WazeRes = best ? { at: Date.now(), minutes: Math.round(best.duration), km: typeof best.distance === 'number' ? Math.round(best.distance * 10) / 10 : undefined, route: best.name || undefined }
    : { at: Date.now(), minutes: NaN, error: 'Waze nie znalazł trasy / adresu' };
  wazeCache.set(key, v);
  if (isFinite(v.minutes)) lastDur.set(origin + '|' + destination, v.minutes);
  if (wazeCache.size > 300) wazeCache.delete(wazeCache.keys().next().value!);
  return v;
}

export async function trips(ha: HaClient, q: TripQuery, events: (entities: string[], start: string, end: string) => Promise<any[]>): Promise<{ trips: Trip[]; at: number }> {
  const now = Date.now();
  const start = new Date(now - 30 * 60_000).toISOString(), end = new Date(now + q.hours * 3600_000).toISOString();
  const list = await events(q.calendars.map((c) => c.entity), start, end);
  const skip = q.skip.map((s) => s.toLowerCase()).filter(Boolean);
  const out: Trip[] = [];
  for (const ev of list) {
    if (ev.allDay || !ev.location || !ev.start) continue;
    const t0 = +new Date(ev.start);
    if (!(t0 > now) || t0 > now + q.hours * 3600_000) continue;
    const text = (ev.summary + ' ' + ev.location).toLowerCase();
    if (skip.some((s) => text.includes(s))) continue;
    if (/^(https?:\/\/|teams|zoom|google meet|meet\.google|online)/i.test(String(ev.location).trim())) continue; // online meetings
    const cal = q.calendars.find((c) => c.entity === ev.calendar);
    // a person away from home starts from where they are
    const p = cal?.person ? ha.states.get(cal.person) : undefined;
    const fromPerson = !!p && p.state !== 'home' && !!coords(ha, cal!.person!);
    const from = fromPerson ? cal!.person! : q.origin;
    const trip: Trip = { calendar: ev.calendar, summary: ev.summary, location: ev.location, start: ev.start, end: ev.end, travel: null, from,
      fromName: fromPerson ? String(p!.attributes.friendly_name ?? '') : undefined };
    out.push(trip);
  }
  out.sort((a, b) => a.start.localeCompare(b.start));
  // travel times for the nearest few only (Waze is a free, shared service)
  for (const t of out.slice(0, 4)) {
    const t0 = +new Date(t.start);
    try {
      // guess = last known driving time on this route (else 30 min); a second call only when the guess was far off
      const dest = await wazePlace(ha, t.location);
      if (!dest.place) { t.error = dest.error; continue; }
      const guess = lastDur.get(t.from + '|' + dest.place) ?? 30;
      let w = await waze(ha, t.from, dest.place, (t0 - now) / 60_000 - guess - q.buffer, q);
      if (isFinite(w.minutes) && Math.abs(w.minutes - guess) > 15) w = await waze(ha, t.from, dest.place, (t0 - now) / 60_000 - w.minutes - q.buffer, q);
      if (isFinite(w.minutes)) {
        t.travel = w.minutes; t.km = w.km; t.route = w.route;
        t.leave = new Date(t0 - (w.minutes + q.buffer) * 60_000).toISOString();
      } else t.error = w.error;
      t.checkedAt = w.at;
    } catch (e: any) { t.error = e.message; break; }
  }
  return { trips: out, at: now };
}

export function tripQuery(src: Record<string, unknown>): TripQuery {
  const cals = String(src.e ?? '').split(',').filter((x) => /^calendar\.[a-z0-9_]+$/.test(x)).slice(0, 12);
  const persons = String(src.p ?? '').split(',');
  const origin = String(src.origin || 'zone.home');
  if (!cals.length) throw err('Wybierz kalendarze', 400);
  if (!/^(zone|person|device_tracker)\.[a-z0-9_]+$/.test(origin)) throw err('Punkt startu musi być strefą, osobą lub trackerem', 400);
  return {
    calendars: cals.map((entity, i) => ({ entity, person: /^(person|device_tracker)\.[a-z0-9_]+$/.test(persons[i] ?? '') ? persons[i] : undefined })),
    origin,
    buffer: Math.max(0, Math.min(120, Number(src.buffer ?? 10) || 0)),
    hours: Math.max(1, Math.min(48, Number(src.hours ?? 12) || 12)),
    region: ['eu', 'us', 'na', 'il', 'au'].includes(String(src.region)) ? String(src.region) : 'eu',
    avoidTolls: src.tolls === '1',
    skip: String(src.skip ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20)
  };
}
export const tripEntities = (q: TripQuery) => [...q.calendars.flatMap((c) => [c.entity, c.person ?? '']), q.origin].filter((e) => e && e !== 'zone.home');
