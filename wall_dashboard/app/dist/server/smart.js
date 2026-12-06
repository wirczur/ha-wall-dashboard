import { log } from './log.js';
const err = (msg, status = 502) => Object.assign(new Error(msg), { status });
// ---------------------------------------------------------------- weather.get_forecasts
const fcCache = new Map();
export async function forecast(ha, entity) {
    if (!/^weather\.[a-z0-9_]+$/.test(entity))
        throw err('To nie jest encja pogody', 400);
    const hit = fcCache.get(entity);
    if (hit && Date.now() - hit.at < 10 * 60_000)
        return hit.data;
    let out = null;
    let lastErr = '';
    // hourly is best for "what to wear"; some integrations only have daily / twice daily
    for (const type of ['hourly', 'twice_daily', 'daily']) {
        try {
            const r = await ha.cmd({ type: 'call_service', domain: 'weather', service: 'get_forecasts', target: { entity_id: entity }, service_data: { type }, return_response: true });
            const list = r?.response?.[entity]?.forecast;
            if (Array.isArray(list) && list.length) {
                out = { type, forecast: list.slice(0, 72) };
                break;
            }
        }
        catch (e) {
            lastErr = e?.message ?? String(e);
        }
    }
    if (!out) {
        const s = ha.states.get(entity);
        if (!s)
            throw err(`Nie ma encji ${entity}${lastErr ? ' (' + lastErr + ')' : ''}`, 404);
        out = { type: 'none', forecast: [] }; // the widget falls back to the current state
    }
    fcCache.set(entity, { at: Date.now(), data: out });
    return out;
}
const wazeCache = new Map();
let wazeMissing = 0;
let noBase = false;
function coords(ha, entity) {
    const a = ha.states.get(entity)?.attributes;
    return a && typeof a.latitude === 'number' && typeof a.longitude === 'number' ? { latitude: a.latitude, longitude: a.longitude } : undefined;
}
async function waze(ha, origin, destination, inMin, q) {
    // future traffic: Waze "time_delta" in whole minutes from now; recheck often when it gets close
    const delta = Math.max(0, Math.round(inMin / 5) * 5);
    const key = [origin, destination, delta, q.region, q.avoidTolls].join('|');
    const ttl = inMin < 90 ? 5 * 60_000 : 20 * 60_000;
    const hit = wazeCache.get(key);
    if (hit && Date.now() - hit.at < ttl)
        return hit;
    if (Date.now() - wazeMissing < 10 * 60_000)
        throw err('Brak integracji Waze Travel Time w HA (Ustawienia → Urządzenia i usługi → Dodaj → Waze Travel Time)');
    const home = noBase ? undefined : coords(ha, 'zone.home');
    let r;
    try {
        r = await ha.cmd({
            type: 'call_service', domain: 'waze_travel_time', service: 'get_travel_times', return_response: true,
            service_data: {
                origin, destination, region: q.region, units: 'metric', vehicle_type: 'car', realtime: delta === 0,
                avoid_toll_roads: q.avoidTolls,
                ...(delta ? { time_delta: { hours: Math.floor(delta / 60), minutes: delta % 60, seconds: 0 } } : {}),
                // address search happens around these coordinates – home instead of the region's capital
                ...(home ? { base_coordinates: home } : {})
            }
        });
    }
    catch (e) {
        const m = String(e?.message ?? e);
        // older HA: no base_coordinates in the action yet → once more without it
        if (home && /base_coordinates|extra keys/i.test(m)) {
            noBase = true;
            return waze(ha, origin, destination, inMin, q);
        }
        if (/not found|unknown service|nie znaleziono|service_not_found|Service .* not found/i.test(m)) {
            wazeMissing = Date.now();
            throw err('Brak integracji Waze Travel Time w HA (Ustawienia → Urządzenia i usługi → Dodaj → Waze Travel Time)');
        }
        const v = { at: Date.now(), minutes: NaN, error: /route|address|geocod|not.?found/i.test(m) ? 'Waze nie znalazł trasy / adresu' : m };
        wazeCache.set(key, v);
        return v;
    }
    const routes = r?.response?.routes ?? [];
    const best = routes.filter((x) => typeof x?.duration === 'number').sort((a, b) => a.duration - b.duration)[0];
    const v = best ? { at: Date.now(), minutes: Math.round(best.duration), km: typeof best.distance === 'number' ? Math.round(best.distance * 10) / 10 : undefined, route: best.name || undefined }
        : { at: Date.now(), minutes: NaN, error: 'Waze nie znalazł trasy / adresu' };
    wazeCache.set(key, v);
    if (wazeCache.size > 300)
        wazeCache.delete(wazeCache.keys().next().value);
    return v;
}
export async function trips(ha, q, events) {
    const now = Date.now();
    const start = new Date(now - 30 * 60_000).toISOString(), end = new Date(now + q.hours * 3600_000).toISOString();
    const list = await events(q.calendars.map((c) => c.entity), start, end);
    const skip = q.skip.map((s) => s.toLowerCase()).filter(Boolean);
    const out = [];
    for (const ev of list) {
        if (ev.allDay || !ev.location || !ev.start)
            continue;
        const t0 = +new Date(ev.start);
        if (!(t0 > now) || t0 > now + q.hours * 3600_000)
            continue;
        const text = (ev.summary + ' ' + ev.location).toLowerCase();
        if (skip.some((s) => text.includes(s)))
            continue;
        if (/^(https?:\/\/|teams|zoom|google meet|meet\.google|online)/i.test(String(ev.location).trim()))
            continue; // online meetings
        const cal = q.calendars.find((c) => c.entity === ev.calendar);
        // a person away from home starts from where they are
        const p = cal?.person ? ha.states.get(cal.person) : undefined;
        const fromPerson = !!p && p.state !== 'home' && !!coords(ha, cal.person);
        const from = fromPerson ? cal.person : q.origin;
        const trip = { calendar: ev.calendar, summary: ev.summary, location: ev.location, start: ev.start, end: ev.end, travel: null, from,
            fromName: fromPerson ? String(p.attributes.friendly_name ?? '') : undefined };
        out.push(trip);
    }
    out.sort((a, b) => a.start.localeCompare(b.start));
    // travel times for the nearest few only (Waze is a free, shared service)
    for (const t of out.slice(0, 6)) {
        const t0 = +new Date(t.start);
        try {
            // first guess 30 min of driving, then once more with the real duration
            let w = await waze(ha, t.from, t.location, (t0 - now) / 60_000 - 30 - q.buffer, q);
            if (isFinite(w.minutes) && Math.abs(w.minutes - 30) > 10)
                w = await waze(ha, t.from, t.location, (t0 - now) / 60_000 - w.minutes - q.buffer, q);
            if (isFinite(w.minutes)) {
                t.travel = w.minutes;
                t.km = w.km;
                t.route = w.route;
                t.leave = new Date(t0 - (w.minutes + q.buffer) * 60_000).toISOString();
            }
            else
                t.error = w.error;
            t.checkedAt = w.at;
        }
        catch (e) {
            t.error = e.message;
            break;
        }
    }
    return { trips: out, at: now };
}
export function tripQuery(src) {
    const cals = String(src.e ?? '').split(',').filter((x) => /^calendar\.[a-z0-9_]+$/.test(x)).slice(0, 12);
    const persons = String(src.p ?? '').split(',');
    const origin = String(src.origin || 'zone.home');
    if (!cals.length)
        throw err('Wybierz kalendarze', 400);
    if (!/^(zone|person|device_tracker)\.[a-z0-9_]+$/.test(origin))
        throw err('Punkt startu musi być strefą, osobą lub trackerem', 400);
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
export const tripEntities = (q) => [...q.calendars.flatMap((c) => [c.entity, c.person ?? '']), q.origin].filter((e) => e && e !== 'zone.home');
void log;
