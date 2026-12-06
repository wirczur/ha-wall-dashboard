// "Wyjazdy": upcoming calendar events that have a place, with the driving time from Waze (HA integration
// Waze Travel Time, traffic predicted for the time you'll leave) and the time to leave. Reminds on the panel.
import { useEffect, useRef, useState, type CSSProperties, type FC } from 'react';
import { createPortal } from 'react-dom';
import type { WidgetDef } from '../../../shared/types';
import { api } from '../lib/api';
import { Icon } from '../ui/Icon';
import { CAL_COLORS } from './calendar';

export interface TripCal { entity: string; person?: string; name?: string; color?: string }
interface Trip { calendar: string; summary: string; location: string; start: string; travel: number | null; km?: number; route?: string; leave?: string; from: string; fromName?: string; error?: string }

const hm = (d: Date) => d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
const mins = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} h ${m % 60 ? (m % 60) + ' min' : ''}`.trim() : m + ' min');
const place = (l: string) => l.split(/\n|,/)[0].trim() || l;
const dayPfx = (d: Date, now: Date) => (d.toDateString() === now.toDateString() ? '' : d.toDateString() === new Date(+now + 864e5).toDateString() ? 'jutro ' : d.toLocaleDateString('pl-PL', { weekday: 'short' }) + ' ');

/** reminders already shown on this panel – shared, so two "Wyjazdy" widgets don't both pop up */
const SHOWN = new Set<string>();
export function tripCals(o: Record<string, any>): TripCal[] {
  return (Array.isArray(o.calendars) ? o.calendars : []).filter((c: any) => c && typeof c.entity === 'string' && c.entity.startsWith('calendar.'));
}

export const TripsWidget: FC<{ w: WidgetDef }> = ({ w }) => {
  const o = w.options ?? {};
  const cals = tripCals(o);
  const buffer = Number(o.buffer ?? 10), remind = Number(o.remind ?? 15), hours = Number(o.hours ?? 12);
  const [data, setData] = useState<Trip[] | null>(null);
  const [err, setErr] = useState('');
  const [now, setNow] = useState(() => new Date());
  const [alert, setAlert] = useState<{ key: string; trip: Trip; now: boolean } | null>(null);
  const shown = useRef(SHOWN);

  const q = new URLSearchParams({
    e: cals.map((c) => c.entity).join(','), p: cals.map((c) => c.person ?? '').join(','),
    origin: o.origin || 'zone.home', buffer: String(buffer), hours: String(hours), region: o.region || 'eu',
    ...(o.tolls ? { tolls: '1' } : {}), ...(o.skip ? { skip: String(o.skip) } : {})
  }).toString();

  useEffect(() => { const t = setInterval(() => setNow(new Date()), 30_000); return () => clearInterval(t); }, []);
  // refresh: every 5 min, every 2 min when someone has to leave within the hour
  const soonest = data?.find((t) => t.leave && +new Date(t.leave) > Date.now() - 600_000);
  const fast = !!soonest?.leave && +new Date(soonest.leave) - Date.now() < 3600_000;
  useEffect(() => {
    if (!cals.length) return;
    let dead = false;
    const load = () => api.get<{ trips: Trip[] }>('trips?' + q).then((d) => { if (!dead) { setData(d.trips); setErr(''); } }).catch((e) => !dead && setErr(e.message));
    load();
    const t = setInterval(load, fast ? 120_000 : 300_000);
    return () => { dead = true; clearInterval(t); };
  }, [q, fast]); // eslint-disable-line react-hooks/exhaustive-deps

  // reminder on the panel: "remind" minutes before leaving and at the time to leave
  useEffect(() => {
    if (!data || o.alerts === false) return;
    for (const t of data) {
      if (!t.leave) continue;
      const left = (+new Date(t.leave) - +now) / 60_000;
      const stage = left <= 0 && left > -10 ? 'now' : left > 0 && left <= remind ? 'soon' : '';
      const key = t.calendar + t.start + t.summary + stage;
      if (stage && !shown.current.has(key)) { shown.current.add(key); setAlert({ key, trip: t, now: stage === 'now' }); navigator.vibrate?.([30, 60, 30]); break; }
    }
  }, [data, now]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!alert) return; const t = setTimeout(() => setAlert(null), 3 * 60_000); return () => clearTimeout(t); }, [alert]);

  if (!cals.length) return <div className="tp tp-empty">Wybierz kalendarze w ustawieniach widgetu</div>;
  const list = (data ?? []).filter((t) => +new Date(t.start) > +now).slice(0, Number(o.count ?? 4));
  const colorOf = (cal: string) => { const i = cals.findIndex((c) => c.entity === cal); return cals[i]?.color || CAL_COLORS[Math.max(0, i) % CAL_COLORS.length]; };
  const small = w.h <= 2;
  const title = w.title || 'Wyjazdy';

  const status = (t: Trip) => {
    if (!t.leave) return { cls: '', text: t.error ? 'brak czasu dojazdu' : 'liczę dojazd…' };
    const left = Math.round((+new Date(t.leave) - +now) / 60_000);
    if (left <= 0) return { cls: 'late', text: left > -5 ? 'wyjedź teraz!' : `spóźnienie ${-left} min` };
    if (left <= remind) return { cls: 'soon', text: `wyjedź za ${left} min` };
    if (left < 180) return { cls: '', text: `wyjazd za ${mins(left)}` };
    return { cls: '', text: '' };
  };

  if (!list.length) return <div className="tp tp-empty">{err || (data ? `Brak wyjazdów w ciągu ${hours} h (wydarzenia z miejscem)` : 'Sprawdzam kalendarze…')}</div>;

  const banner = alert && createPortal(
    <div className={'tp-alert' + (alert.now ? ' now' : '')} role="alert" onClick={() => setAlert(null)}>
      <Icon name="mdi:car-clock" size={34} />
      <div><b>{alert.now ? 'Czas wyjeżdżać' : `Za ${Math.max(1, Math.round((+new Date(alert.trip.leave!) - +now) / 60_000))} min wyjazd`}: {alert.trip.summary}</b>
        <span>{place(alert.trip.location)} · na {hm(new Date(alert.trip.start))} · jazda {alert.trip.travel != null ? mins(alert.trip.travel) : '?'}{alert.trip.route ? ' przez ' + alert.trip.route : ''}</span></div>
      <button className="tp-ok" aria-label="Zamknij">OK</button>
    </div>, document.body);

  if (small) {
    const t = list[0], s = status(t), st = new Date(t.start);
    return <div className={'tp tp-small ' + s.cls}>{banner}
      <Icon name="mdi:car-clock" size={26} />
      <div className="tp-txt"><b>{t.summary} · {dayPfx(st, now)}{hm(st)}</b>
        <small>{t.leave ? `wyjedź ${hm(new Date(t.leave))} · ${mins(t.travel!)}` : s.text}{s.text && t.leave ? ' · ' + s.text : ''}</small></div>
    </div>;
  }
  return (
    <div className="tp">{banner}
      <div className="tp-h"><Icon name="mdi:car-clock" size={20} />{!w.style?.hideTitle && <b className="w-title">{title}</b>}<span className="grow" />{err && <small className="tp-e" title={err}>!</small>}</div>
      <div className="tp-list">
        {list.map((t, i) => {
          const st = new Date(t.start), s = status(t);
          return (
            <div key={i} className={'tp-row ' + s.cls} style={{ '--tc': colorOf(t.calendar) } as CSSProperties}>
              <div className="tp-time"><b>{hm(st)}</b><small>{dayPfx(st, now).trim()}</small></div>
              <div className="tp-main">
                <b>{t.summary}</b>
                <small><Icon name="mdi:map-marker-outline" size={13} /> {place(t.location)}{t.fromName ? ` · z: ${t.fromName}` : ''}</small>
                {t.leave
                  ? <span className="tp-leave">wyjedź <b>{hm(new Date(t.leave))}</b> · {mins(t.travel!)}{t.km ? ` · ${String(t.km).replace('.', ',')} km` : ''}{s.text ? <em> · {s.text}</em> : null}</span>
                  : <span className="tp-leave muted" title={t.error}>{t.error ? 'Brak czasu dojazdu – ' + t.error : 'liczę dojazd…'}</span>}
              </div>
            </div>
          );
        })}
      </div>
      <small className="tp-note">dojazd z Waze, z zapasem {buffer} min</small>
    </div>
  );
};
