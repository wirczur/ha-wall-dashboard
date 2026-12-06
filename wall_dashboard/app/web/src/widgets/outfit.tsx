// "Co ubrać": clothes from the HA weather forecast – feels-like temperature, rain / snow, fog, wind, UV.
// Hourly forecast (weather.get_forecasts through the add-on) for the part of the day you'll be out;
// in the evening it already shows tomorrow, so clothes can be prepared the night before.
import { useEffect, useState, type FC } from 'react';
import type { HassState, WidgetDef } from '../../../shared/types';
import { api } from '../lib/api';
import { useEntities } from '../lib/hass';
import { Icon } from '../ui/Icon';

export interface OutfitProfile { name: string; /** + = feels the cold more (children, "zmarzluch") */ offset: number; kid?: boolean }
interface Hour { t: Date; temp: number; feels: number; precip: number; prob: number; cond: string; wind: number; gust: number; uv?: number; hum?: number }
interface Item { icon: string; text: string; tone?: 'warn' | 'err' }

const COND_ICON: Record<string, string> = {
  'clear-night': 'mdi:weather-night', cloudy: 'mdi:weather-cloudy', exceptional: 'mdi:alert-circle-outline', fog: 'mdi:weather-fog', hail: 'mdi:weather-hail',
  lightning: 'mdi:weather-lightning', 'lightning-rainy': 'mdi:weather-lightning-rainy', partlycloudy: 'mdi:weather-partly-cloudy', pouring: 'mdi:weather-pouring',
  rainy: 'mdi:weather-rainy', snowy: 'mdi:weather-snowy', 'snowy-rainy': 'mdi:weather-snowy-rainy', sunny: 'mdi:weather-sunny', windy: 'mdi:weather-windy', 'windy-variant': 'mdi:weather-windy-variant'
};
const RAINY = /rain|pouring|lightning|hail/;
const SNOWY = /snow/;

/** apparent temperature: wind chill when cold and windy, a simple heat index when hot and humid */
function feelsLike(t: number, windKmh: number, hum?: number) {
  if (t <= 10 && windKmh > 4.8) return 13.12 + 0.6215 * t - 11.37 * windKmh ** 0.16 + 0.3965 * t * windKmh ** 0.16;
  if (t >= 26 && hum != null && hum > 40) return t + (hum - 40) * 0.1 * ((t - 26) / 4 + 1) * 0.5;
  return t;
}

function hoursOf(fc: { type: string; forecast: any[] } | null, s?: HassState): Hour[] {
  const a = s?.attributes ?? {};
  const toC = (v: number) => (/F/.test(String(a.temperature_unit ?? '')) ? (v - 32) / 1.8 : v);
  const wu = String(a.wind_speed_unit ?? 'km/h');
  const toKmh = (v: number) => (wu === 'm/s' ? v * 3.6 : wu === 'mph' ? v * 1.609 : wu === 'kn' ? v * 1.852 : v);
  const toMm = (v: number) => (/in/.test(String(a.precipitation_unit ?? '')) ? v * 25.4 : v);
  const num = (v: unknown) => (v == null || v === '' || isNaN(Number(v)) ? undefined : Number(v));
  const mk = (t: Date, f: any, temp: number): Hour => {
    const wind = toKmh(num(f.wind_speed) ?? 0), hum = num(f.humidity);
    const ap = num(f.apparent_temperature);
    return { t, temp, feels: ap != null ? toC(ap) : feelsLike(temp, wind, hum), precip: toMm(num(f.precipitation) ?? 0), prob: num(f.precipitation_probability) ?? (RAINY.test(f.condition ?? '') || SNOWY.test(f.condition ?? '') ? 70 : 0),
      cond: String(f.condition ?? ''), wind, gust: toKmh(num(f.wind_gust_speed) ?? 0), uv: num(f.uv_index), hum };
  };
  const list: Hour[] = [];
  if (fc?.type === 'hourly') for (const f of fc.forecast) { const t = num(f.temperature); if (t != null) list.push(mk(new Date(f.datetime), f, toC(t))); }
  else if (fc && fc.forecast.length) {
    // daily / twice daily: spread each entry over its hours, low in the morning → high in the afternoon
    const step = fc.type === 'twice_daily' ? 12 : 24;
    for (const f of fc.forecast.slice(0, 4)) {
      const d0 = new Date(f.datetime), hi = num(f.temperature), lo = num(f.templow) ?? (hi != null ? hi - 6 : undefined);
      if (hi == null) continue;
      for (let h = 0; h < step; h++) {
        const t = new Date(+d0 + h * 3600_000), hr = t.getHours();
        const k = Math.max(0, Math.sin(((hr - 6) / 18) * Math.PI)); // 0 at 6:00, 1 around 15:00
        list.push(mk(t, f, toC(lo! + (hi - lo!) * k)));
      }
    }
  }
  if (!list.length && s && num(a.temperature) != null) list.push(mk(new Date(), { ...a, condition: s.state }, toC(Number(a.temperature))));
  return list;
}

type Win = 'auto' | 'now' | 'day' | 'tomorrow';
function windowOf(win: Win, now: Date): { from: Date; to: Date; label: string } {
  const at = (d: number, h: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + d, h);
  const h = now.getHours();
  if (win === 'now') return { from: now, to: new Date(+now + 3 * 3600_000), label: 'Teraz' };
  if (win === 'tomorrow' || (win === 'auto' && h >= 19)) return { from: at(1, 7), to: at(1, 20), label: 'Jutro' };
  if (win === 'auto' && h < 5) return { from: at(0, 7), to: at(0, 20), label: 'Dziś' };
  return { from: now, to: new Date(Math.max(+now + 3 * 3600_000, +at(0, 22))), label: win === 'day' ? 'Do wieczora' : 'Dziś' };
}

const hh = (d: Date) => String(d.getHours()).padStart(2, '0') + ':00';
const deg = (v: number) => Math.round(v) + '°';
const one = (a: Hour, b: Hour) => (a === b ? `ok. ${a.t.getHours()}:00` : `${a.t.getHours()}–${new Date(+b.t + 3600_000).getHours()}`);
/** "14–17" from consecutive hours */
function spans(hs: Hour[]) {
  const out: string[] = [];
  let a: Hour | null = null, b: Hour | null = null;
  for (const x of hs) {
    if (a && b && +x.t - +b.t <= 3600_000 * 1.5) { b = x; continue; }
    if (a && b) out.push(one(a, b));
    a = b = x;
  }
  if (a && b) out.push(one(a, b));
  return out.slice(0, 2).join(', ');
}

export interface Advice { main: Item[]; extra: Item[]; warn: Item[]; summary: string; headline: string; fmin: number; fmax: number }
export function advise(hs: Hour[], p: OutfitProfile): Advice {
  const f = hs.map((x) => x.feels - p.offset);
  const fmin = Math.min(...f), fmax = Math.max(...f);
  const rain = hs.filter((x) => !SNOWY.test(x.cond) && (x.precip >= 0.3 || x.prob >= 50 || RAINY.test(x.cond)) && !(x.temp <= 0.5 && x.precip > 0));
  const snow = hs.filter((x) => SNOWY.test(x.cond) || (x.temp <= 0.5 && x.precip >= 0.2));
  const maybe = hs.filter((x) => x.prob >= 30 && x.prob < 50 && x.precip < 0.3 && !RAINY.test(x.cond));
  const fog = hs.filter((x) => x.cond === 'fog');
  const mm = hs.reduce((s, x) => s + x.precip, 0);
  const maxRain = Math.max(0, ...rain.map((x) => x.precip));
  const maxProb = Math.max(0, ...hs.map((x) => x.prob));
  const gust = Math.max(0, ...hs.map((x) => Math.max(x.gust, x.wind)));
  const uv = Math.max(0, ...hs.map((x) => x.uv ?? 0));
  const ice = hs.some((x) => x.temp >= -4 && x.temp <= 1 && (x.precip > 0 || RAINY.test(x.cond) || x.cond === 'snowy-rainy' || (x.hum ?? 0) >= 95));

  const main: Item[] = [];
  const c = fmin;
  if (c <= -10) main.push({ icon: 'jacket', text: 'Kurtka puchowa' }, { icon: 'beanie', text: 'Czapka, szalik i rękawiczki' }, { icon: 'sweater', text: 'Bielizna termiczna' }, { icon: 'boot', text: 'Zimowe buty' });
  else if (c <= 0) main.push({ icon: 'jacket', text: 'Kurtka zimowa' }, { icon: 'beanie', text: 'Czapka, szalik i rękawiczki' }, { icon: 'boot', text: 'Zimowe buty' });
  else if (c <= 5) main.push({ icon: 'jacket', text: 'Ciepła kurtka' }, { icon: 'mitten', text: 'Czapka i rękawiczki' });
  else if (c <= 10) main.push({ icon: 'jacket', text: 'Kurtka przejściowa' }, { icon: 'sweater', text: 'Sweter lub bluza' });
  else if (c <= 15) main.push({ icon: 'jacket', text: 'Lekka kurtka lub softshell' });
  else if (c <= 20) main.push({ icon: 'sweater', text: 'Bluza lub sweter' }, { icon: 'mdi:hanger', text: 'Długie spodnie' });
  else if (c <= 25) main.push({ icon: 'tshirt', text: 'T-shirt' }, ...(fmin < 18 ? [{ icon: 'sweater', text: 'Lekka bluza na chłodniejsze godziny' }] : []));
  else main.push({ icon: 'tshirt', text: 'Krótki rękaw' }, { icon: 'shorts', text: 'Krótkie spodenki' }, { icon: 'mdi:hat-fedora', text: 'Czapka z daszkiem' }, { icon: 'mdi:cup-water', text: 'Woda' });

  const extra: Item[] = [];
  const windy = gust >= 40;
  if (rain.length && (maxRain >= 4 || windy)) extra.push({ icon: 'raincoat', text: windy ? 'Kurtka przeciwdeszczowa – wiatr połamie parasol' : 'Kurtka przeciwdeszczowa' });
  else if (rain.length) extra.push({ icon: 'mdi:umbrella-outline', text: 'Parasol' });
  else if (maybe.length) extra.push({ icon: 'mdi:umbrella-outline', text: 'Parasol na wszelki wypadek' });
  if (snow.length || mm >= 3) extra.push({ icon: 'boot', text: snow.length ? 'Buty za kostkę, nieprzemakalne' : 'Nieprzemakalne buty' });
  if (uv >= 6) extra.push({ icon: 'mdi:sunglasses', text: 'Okulary i krem z filtrem' });
  else if (uv >= 3 && fmax >= 18) extra.push({ icon: 'mdi:sunglasses', text: 'Okulary przeciwsłoneczne' });
  if (p.kid && (fog.length || hs.some((x) => x.t.getHours() < 8 || x.t.getHours() >= 16))) extra.push({ icon: 'vest', text: 'Odblaski' });

  const warn: Item[] = [];
  if (fmax - fmin >= 7) warn.push({ icon: 'mdi:layers-outline', text: `Na cebulkę: od ${deg(fmin)} do ${deg(fmax)} odczuwalnej` });
  if (fog.length) warn.push({ icon: 'mdi:weather-fog', text: `Mgła ${spans(fog)} – jedź wolniej, wyjedź wcześniej`, tone: 'warn' });
  if (ice) warn.push({ icon: 'mdi:snowflake-alert', text: 'Możliwa gołoledź – ślisko na chodnikach i drogach', tone: 'err' });
  if (gust >= 50) warn.push({ icon: 'mdi:weather-windy', text: `Silny wiatr, porywy do ${Math.round(gust)} km/h`, tone: 'warn' });
  if (maxRain >= 8) warn.push({ icon: 'mdi:weather-pouring', text: 'Ulewa – możliwe kałuże i utrudnienia', tone: 'warn' });

  const bits = [`odczuwalna ${fmin === fmax ? deg(fmin) : deg(fmin) + '…' + deg(fmax)}`];
  if (snow.length) bits.push(`śnieg ${spans(snow)}`);
  if (rain.length) bits.push(`deszcz ${spans(rain)}${maxProb ? ` (${Math.round(maxProb)}%)` : ''}`);
  else if (maybe.length) bits.push(`możliwy deszcz ${spans(maybe)}`);
  else if (!snow.length) bits.push('bez opadów');
  if (fog.length) bits.push('mgła');
  const rainItem = extra.find((x) => /Parasol|przeciwdeszcz/.test(x.text))?.text.replace(/ –.*$/, '').replace(' na wszelki wypadek', '');
  const headline = [main[0]?.text, rainItem && rainItem.charAt(0).toLowerCase() + rainItem.slice(1)].filter(Boolean).join(' + ');
  return { main, extra, warn, summary: bits.join(' · '), headline, fmin, fmax };
}

export const OutfitWidget: FC<{ w: WidgetDef }> = ({ w }) => {
  const o = w.options ?? {};
  const entity: string | undefined = w.entity || o.weather;
  const [s] = useEntities([entity ?? '']);
  const [fc, setFc] = useState<{ type: string; forecast: any[] } | null>(null);
  const [err, setErr] = useState('');
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 5 * 60_000); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!entity) return;
    let dead = false;
    const load = () => api.get<{ type: string; forecast: any[] }>(`forecast?e=${encodeURIComponent(entity)}`)
      .then((d) => { if (!dead) { setFc(d); setErr(''); } }).catch((e) => !dead && setErr(e.message));
    load();
    const t = setInterval(load, 15 * 60_000);
    return () => { dead = true; clearInterval(t); };
  }, [entity]);

  if (!entity) return <div className="of of-empty">Wybierz encję pogody (weather.*)</div>;
  const all = hoursOf(fc, s);
  const win = windowOf((o.window as Win) || 'auto', now);
  let hs = all.filter((x) => +x.t + 3600_000 > +win.from && +x.t < +win.to);
  if (!hs.length) hs = all.slice(0, 1);
  if (!hs.length) return <div className="of of-empty">{err || (fc ? 'Brak prognozy' : 'Wczytuję prognozę…')}</div>;
  const profiles: OutfitProfile[] = Array.isArray(o.profiles) && o.profiles.length ? o.profiles : [{ name: '', offset: Number(o.offset) || 0 }];
  const adv = profiles.map((p) => advise(hs, { ...p, offset: Number(p.offset) || 0 }));
  const a = adv[0];
  const small = w.h <= 2 || w.w <= 3;
  const big = w.h >= 6 && w.w >= 6;
  const title = w.title || 'Co ubrać';
  const icon = COND_ICON[hs[Math.min(hs.length - 1, 2)]?.cond] ?? 'mdi:hanger';

  if (small) return (
    <div className="of of-small" title={a.summary}>
      <Icon name={icon} size={28} />
      <div className="of-txt"><b>{a.headline}</b><small>{win.label} · {a.summary}</small></div>
    </div>
  );
  const strip = all.filter((x) => +x.t + 3600_000 > +now).slice(0, 12);
  return (
    <div className="of">
      <div className="of-h">
        <Icon name={icon} size={22} />
        {!w.style?.hideTitle && <b className="w-title">{title}</b>}
        <span className="of-when">{win.label}{win.label !== 'Teraz' ? ` ${hh(win.from).slice(0, 2)}–${hh(win.to).slice(0, 2)}` : ''}</span>
      </div>
      <div className="of-sum">{a.summary}</div>
      {profiles.length > 1 ? (
        <>
          <div className="of-prof">
            {profiles.map((p, i) => (
              <div key={i} className="of-prow"><Icon name={adv[i].main[0]?.icon ?? 'jacket'} size={22} />
                <div><b>{p.name || 'Wszyscy'}</b><span>{[...adv[i].main, ...adv[i].extra.filter((x) => !a.extra.some((y) => y.text === x.text))].map((x, j) => (j ? x.text.charAt(0).toLowerCase() + x.text.slice(1) : x.text)).join(', ')}</span></div>
              </div>
            ))}
          </div>
          {a.extra.length > 0 && <div className="of-items">{a.extra.map((x, j) => <span key={j} className="of-it"><Icon name={x.icon} size={18} />{x.text}</span>)}</div>}
        </>
      ) : (
        <div className="of-items">{[...a.main, ...a.extra].map((x, j) => <span key={j} className={'of-it' + (j === 0 ? ' lead' : '')}><Icon name={x.icon} size={j === 0 ? 24 : 20} />{x.text}</span>)}</div>
      )}
      {a.warn.length > 0 && <div className="of-warn">{a.warn.map((x, i) => <span key={i} className={x.tone ?? ''}><Icon name={x.icon} size={16} />{x.text}</span>)}</div>}
      {big && strip.length > 1 && fc?.type === 'hourly' && (
        <div className="of-strip" aria-label="Prognoza godzinowa">
          {strip.map((x, i) => (
            <div key={i} className={'of-hr' + (+x.t >= +win.from && +x.t < +win.to ? ' in' : '')}>
              <small>{x.t.getHours()}</small>
              <Icon name={COND_ICON[x.cond] ?? 'mdi:weather-cloudy'} size={20} />
              <b>{deg(x.feels)}</b>
              <i style={{ height: Math.round(Math.min(100, Math.max(x.prob, x.precip * 20))) / 100 * 18 + 'px' }} title={`${Math.round(x.prob)}% · ${x.precip.toFixed(1)} mm`} />
            </div>
          ))}
        </div>
      )}
      {err && <small className="muted">{err}</small>}
    </div>
  );
};
