// 3D printer tile – Bambu Lab through greghesp/ha-bambulab (works with any printer whose entities are mapped
// by hand). Status, stage, progress with end time, layers, temperatures, AMS spools with colours and what is
// left, cover image / camera, pause / resume / stop, chamber light, speed and the printer's errors.
import { useEffect, useState, type FC } from 'react';
import { createPortal } from 'react-dom';
import type { HassState, WidgetDef } from '../../../shared/types';
import { keyQuery } from '../lib/boot';
import { hass, useEntities } from '../lib/hass';
import { Icon } from '../ui/Icon';

export interface PrinterOptions {
  status?: string; stage?: string; progress?: string; remaining?: string; endTime?: string; layer?: string; layers?: string; task?: string;
  nozzle?: string; nozzleTarget?: string; bed?: string; bedTarget?: string; chamber?: string;
  cover?: string; camera?: string; light?: string; speed?: string; pause?: string; resume?: string; stop?: string;
  printError?: string; hms?: string; online?: string; door?: string; trays?: string[]; external?: string;
  /** confirm before "Stop" (default on) */
  confirmStop?: boolean;
}

const STATUS: Record<string, [string, string]> = {
  running: ['Drukuje', 'run'], prepare: ['Przygotowuje', 'run'], slicing: ['Przygotowuje plik', 'run'], init: ['Uruchamia się', 'run'],
  pause: ['Pauza', 'warn'], failed: ['Druk przerwany', 'err'], finish: ['Gotowe', 'ok'], idle: ['Wolna', ''], offline: ['Offline', 'off'], unavailable: ['Niedostępna', 'off'], unknown: ['—', 'off']
};
const STAGE: Record<string, string> = {
  printing: 'Druk', auto_bed_leveling: 'Poziomowanie stołu', bed_level_phase_1: 'Poziomowanie stołu (1/2)', bed_level_phase_2: 'Poziomowanie stołu (2/2)', bed_level_high_temperature: 'Poziomowanie stołu',
  heatbed_preheating: 'Grzanie stołu', heatbed_stabilizing: 'Stabilizacja stołu', waiting_for_heatbed_temperature: 'Grzanie stołu', heating_hotend: 'Grzanie dyszy', heating_chamber: 'Grzanie komory',
  changing_filament: 'Zmiana filamentu', filament_loading: 'Ładowanie filamentu', filament_unloading: 'Wyjmowanie filamentu', preparing_ams: 'Przygotowanie AMS',
  calibrating_extrusion: 'Kalibracja ekstruzji', calibrating_extrusion_flow: 'Kalibracja przepływu', calibrating_motor_noise: 'Kalibracja silników', calibrating_micro_lidar: 'Kalibracja lidaru',
  scanning_bed_surface: 'Skanowanie stołu', inspecting_first_layer: 'Kontrola pierwszej warstwy', identifying_build_plate_type: 'Rozpoznawanie płyty', homing_toolhead: 'Bazowanie głowicy',
  cleaning_nozzle_tip: 'Czyszczenie dyszy', sweeping_xy_mech_mode: 'Rozruch osi XY', cooling_chamber: 'Chłodzenie komory', heated_bedcooling: 'Chłodzenie stołu', cooling_nozzle: 'Chłodzenie dyszy',
  thermal_preconditioning: 'Przygotowanie termiczne', print_calibration_lines: 'Linie kalibracyjne', purifying_chamber_air: 'Oczyszczanie powietrza', pre_extrusion_before_printing: 'Wstępne wytłaczanie',
  paused_user: 'Wstrzymane przez Ciebie', paused_filament_runout: 'Skończył się filament', paused_front_cover_falling: 'Pauza – przednia pokrywa', paused_nozzle_temperature_malfunction: 'Pauza – temperatura dyszy',
  paused_heat_bed_temperature_malfunction: 'Pauza – temperatura stołu', paused_skipped_step: 'Pauza – zgubione kroki', paused_ams_lost: 'Pauza – brak połączenia z AMS', paused_low_fan_speed_heat_break: 'Pauza – wentylator hotendu',
  paused_chamber_temperature_control_error: 'Pauza – temperatura komory', paused_user_gcode: 'Pauza z G-code', paused_nozzle_filament_covered_detected: 'Pauza – filament na dyszy', paused_cutter_error: 'Pauza – obcinacz',
  paused_first_layer_error: 'Pauza – błąd pierwszej warstwy', paused_nozzle_clog: 'Pauza – zatkana dysza', m400_pause: 'Pauza (M400)', idle: '', offline: ''
};
const stageText = (s?: string) => (!s || ['unknown', 'unavailable'].includes(s) ? '' : STAGE[s] ?? s.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()));
const ok = (s?: HassState) => !!s && !['unknown', 'unavailable', ''].includes(s.state);
const num = (s?: HassState) => (ok(s) && isFinite(Number(s!.state)) ? Number(s!.state) : NaN);
const dur = (min: number) => { const m = Math.max(0, Math.round(min)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60 ? (m % 60) + ' min' : ''}`.trim() : m + ' min'; };
/** remaining time in minutes from a duration sensor (min / h / s) */
const minutesOf = (s?: HassState) => {
  const v = num(s); if (!isFinite(v)) return NaN;
  const u = String(s!.attributes.unit_of_measurement ?? 'min');
  return u === 'h' ? v * 60 : u === 's' ? v / 60 : u === 'd' ? v * 1440 : v;
};
const hm = (d: Date) => d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
const dayPfx = (d: Date) => { const n = new Date(); return d.toDateString() === n.toDateString() ? '' : d.toDateString() === new Date(+n + 864e5).toDateString() ? 'jutro ' : d.toLocaleDateString('pl-PL', { weekday: 'short' }) + ' '; };

/** errors of the printer: print_error attribute "error", HMS "1-Error"… */
function errorsOf(pe?: HassState, hms?: HassState): string[] {
  const out: string[] = [];
  if (pe?.state === 'on' && pe.attributes.error) out.push(String(pe.attributes.error));
  if (hms?.state === 'on') for (const [k, v] of Object.entries(hms.attributes)) if (/^\d+-Error$/.test(k) && v) out.push(String(v));
  return [...new Set(out)].slice(0, 3);
}

interface Spool { color: string; type: string; name: string; remain: number; active: boolean; empty: boolean; slot: string }
function spoolOf(s?: HassState, slot = ''): Spool | null {
  if (!s || s.state === 'unavailable') return null;
  const a = s.attributes;
  const empty = !!a.empty || s.state === 'Empty' || s.state === 'empty';
  const remain = a.remain_enabled === false ? NaN : Number(a.remain ?? NaN);
  return { color: typeof a.color === 'string' && /^#[0-9a-f]{6}/i.test(a.color) ? a.color.slice(0, 7) : '#888', type: String(a.type ?? ''), name: String(a.name ?? s.state ?? ''),
    remain: remain >= 0 ? remain : NaN, active: !!a.active || !!a.in_extruder, empty, slot: String(a.slot ?? slot) };
}

export const PrinterWidget: FC<{ w: WidgetDef; notify?(m: string): void }> = ({ w, notify }) => {
  const o = (w.options ?? {}) as PrinterOptions;
  const statusE = o.status || w.entity || '';
  const trays = (o.trays ?? []).slice(0, 8);
  const ids = [statusE, o.stage, o.progress, o.remaining, o.endTime, o.layer, o.layers, o.task, o.nozzle, o.nozzleTarget, o.bed, o.bedTarget, o.chamber,
    o.light, o.speed, o.printError, o.hms, o.online, o.door, o.cover, o.external, ...trays].map((x) => x ?? '');
  const [st, stage, prog, rem, end, layer, layers, task, noz, nozT, bed, bedT, cham, light, speed, pe, hms, online, door, cover, ext, ...trayS] = useEntities(ids);
  const [view, setView] = useState<'' | 'camera' | 'cover'>('');
  const [askStop, setAskStop] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);

  if (!statusE) return <div className="p3 p3-empty">Wybierz drukarkę („Wykryj drukarkę” w ustawieniach widgetu)</div>;
  const raw = online?.state === 'off' ? 'offline' : String(st?.state ?? 'unknown');
  const [label, tone] = STATUS[raw] ?? [raw, ''];
  const busy = ['running', 'prepare', 'slicing', 'pause', 'init'].includes(raw);
  const paused = raw === 'pause';
  const pct = Math.max(0, Math.min(100, num(prog)));
  const left = minutesOf(rem);
  const endD = ok(end) && !isNaN(Date.parse(end!.state)) ? new Date(end!.state) : isFinite(left) ? new Date(now + left * 60_000) : null;
  const stg = stageText(stage?.state);
  const errs = errorsOf(pe, hms);
  const title = w.title || String(st?.attributes.friendly_name ?? 'Drukarka 3D').replace(/\s*(print status|status druku)$/i, '');
  const taskName = ok(task) ? task!.state : '';
  const spools = trayS.map((s, i) => spoolOf(s, String(i + 1))).filter(Boolean) as Spool[];
  const extSpool = spoolOf(ext, 'Zewn.');
  const temp = (a?: HassState, t?: HassState) => { const v = num(a), x = num(t); return isFinite(v) ? Math.round(v) + (isFinite(x) && x > 0 ? '/' + Math.round(x) : '') + '°' : '—'; };
  const call = (domain: string, service: string, entity: string, data = {}) => { navigator.vibrate?.(10); hass.call(domain, service, data, entity).catch((e: Error) => notify?.(e.message)); };
  const press = (e?: string) => e && call('button', 'press', e);
  const small = w.h <= 2;
  const wide = w.w >= 8;
  const picEntity = view === 'camera' ? o.camera : o.cover;

  const bar = (
    <div className="p3-bar" role="progressbar" aria-valuenow={isFinite(pct) ? pct : 0} aria-valuemin={0} aria-valuemax={100}>
      <i style={{ width: (isFinite(pct) ? pct : 0) + '%' }} />
    </div>
  );
  if (small) return (
    <div className={'p3 p3-small ' + tone}>
      <Icon name="mdi:printer-3d" size={26} />
      <div className="p3-txt">
        <b>{busy && isFinite(pct) ? `${Math.round(pct)}% · ` : ''}{label}{busy && endD ? ` · koniec ${dayPfx(endD)}${hm(endD)}` : ''}</b>
        <small>{errs[0] || (stg && stg !== 'Druk' ? stg : '') || taskName || title}</small>
        {busy && bar}
      </div>
    </div>
  );

  return (
    <div className={'p3 ' + tone + (wide ? ' wide' : '')}>
      <div className="p3-h">
        <Icon name={w.icon || 'mdi:printer-3d'} size={20} />
        {!w.style?.hideTitle && <b className="w-title">{title}</b>}
        <span className={'p3-chip ' + tone}>{label}</span>
      </div>
      <div className="p3-body">
        {(o.cover || o.camera) && busy && (
          <button className="p3-pic" onClick={() => setView(o.camera ? 'camera' : 'cover')} aria-label="Podgląd wydruku">
            {o.cover && ok(cover) ? <img src={'api/media/' + encodeURIComponent(o.cover) + '/art' + keyQuery('t=' + (cover?.last_updated ?? ''))} alt="" /> : <Icon name="mdi:cube-outline" size={34} />}
            {o.camera && <span className="p3-cam"><Icon name="mdi:cctv" size={14} /></span>}
          </button>
        )}
        <div className="p3-main">
          {taskName && busy && <div className="p3-task" title={taskName}>{taskName.replace(/\.(gcode|3mf)$/i, '')}</div>}
          {busy ? <>
            <div className="p3-pct"><b>{isFinite(pct) ? Math.round(pct) : '–'}<small>%</small></b>
              <span>{endD ? <>koniec <b>{dayPfx(endD)}{hm(endD)}</b></> : null}{isFinite(left) ? <> · zostało {dur(left)}</> : null}</span></div>
            {bar}
            <div className="p3-sub">{[stg && stg !== 'Druk' ? stg : '', isFinite(num(layer)) ? `warstwa ${num(layer)}${isFinite(num(layers)) ? '/' + num(layers) : ''}` : ''].filter(Boolean).join(' · ')}</div>
          </> : (
            <div className="p3-idle">{raw === 'finish' ? <><Icon name="mdi:check-circle-outline" size={20} /> {taskName ? `„${taskName.replace(/\.(gcode|3mf)$/i, '')}” gotowe – zdejmij z płyty` : 'Wydruk gotowy – zdejmij z płyty'}</>
              : raw === 'failed' ? <><Icon name="mdi:close-circle-outline" size={20} /> Ostatni druk się nie udał</> : stg || 'Gotowa do druku'}</div>
          )}
        </div>
      </div>
      {errs.length > 0 && <div className="p3-err">{errs.map((e, i) => <span key={i}><Icon name="mdi:alert-circle-outline" size={16} />{e}</span>)}</div>}
      {door?.state === 'on' && busy && <div className="p3-warn"><Icon name="mdi:door-open" size={16} /> Drzwi drukarki otwarte</div>}
      {(o.nozzle || o.bed || o.chamber) && (
        <div className="p3-temps">
          {o.nozzle && <span title="Dysza"><Icon name="mdi:printer-3d-nozzle" size={16} />{temp(noz, nozT)}</span>}
          {o.bed && <span title="Stół"><Icon name="mdi:radiator" size={16} />{temp(bed, bedT)}</span>}
          {o.chamber && ok(cham) && <span title="Komora"><Icon name="mdi:home-thermometer-outline" size={16} />{temp(cham)}</span>}
        </div>
      )}
      {(spools.length > 0 || extSpool) && (
        <div className="p3-ams" aria-label="Filamenty">
          {[...spools, ...(extSpool && !extSpool.empty ? [extSpool] : [])].map((s, i) => (
            <div key={i} className={'p3-spool' + (s.active ? ' on' : '') + (s.empty ? ' empty' : '')} title={`${s.slot}: ${s.name}${isFinite(s.remain) ? ' · ' + s.remain + '%' : ''}`}>
              <i style={{ background: s.empty ? 'transparent' : s.color }} />
              <small>{s.empty ? 'pusto' : s.type || s.name}</small>
              {!s.empty && isFinite(s.remain) && <em className={s.remain <= 10 ? 'low' : ''}>{s.remain}%</em>}
            </div>
          ))}
        </div>
      )}
      <div className="p3-acts">
        {busy && (paused ? o.resume && <button className="rb-b primary" onClick={() => press(o.resume)}><Icon name="mdi:play" size={20} />Wznów</button>
          : o.pause && <button className="rb-b" onClick={() => press(o.pause)}><Icon name="mdi:pause" size={20} />Pauza</button>)}
        {busy && o.stop && <button className="rb-b" onClick={() => (o.confirmStop === false ? press(o.stop) : setAskStop(true))}><Icon name="mdi:stop" size={20} />Stop</button>}
        {o.light && light && <button className={'rb-b ghost' + (light.state === 'on' ? ' p3-lit' : '')} onClick={() => call('light', 'toggle', o.light!)} aria-label="Światło w komorze" title="Światło w komorze"><Icon name={light.state === 'on' ? 'mdi:lightbulb-on' : 'mdi:lightbulb-outline'} size={20} /></button>}
        {o.camera && <button className="rb-b ghost" onClick={() => setView('camera')} aria-label="Kamera drukarki" title="Kamera"><Icon name="mdi:cctv" size={20} /></button>}
        {busy && o.speed && speed && (speed.attributes.options as string[] | undefined)?.length && (
          <select className="rb-mode p3-speed" value={speed.state} onChange={(e) => call('select', 'select_option', o.speed!, { option: e.target.value })} aria-label="Prędkość druku">
            {(speed.attributes.options as string[]).map((x) => <option key={x} value={x}>{({ silent: 'Cicho', standard: 'Normalnie', sport: 'Sport', ludicrous: 'Turbo' } as Record<string, string>)[x] ?? x}</option>)}
          </select>
        )}
      </div>
      {askStop && createPortal(
        <div className="rb-map" onClick={() => setAskStop(false)} role="dialog" aria-label="Zatrzymać druk?">
          <div className="rb-map-box p3-ask" onClick={(e) => e.stopPropagation()}>
            <b>Zatrzymać druk{taskName ? ` „${taskName.replace(/\.(gcode|3mf)$/i, '')}”` : ''}?</b>
            <small>Tego nie da się wznowić – wydruk trzeba będzie zacząć od nowa.</small>
            <div className="p3-acts"><button className="rb-b" onClick={() => setAskStop(false)}>Anuluj</button>
              <button className="rb-b p3-danger" onClick={() => { setAskStop(false); press(o.stop); }}><Icon name="mdi:stop" size={20} />Zatrzymaj</button></div>
          </div>
        </div>, document.body)}
      {view && picEntity && <PrinterView entity={picEntity} title={title} live={busy} onClose={() => setView('')} />}
    </div>
  );
};

/** camera snapshot (refreshed) or the cover image, full screen */
const PrinterView: FC<{ entity: string; title: string; live: boolean; onClose(): void }> = ({ entity, title, live, onClose }) => {
  const [t, setT] = useState(() => Date.now());
  const isCam = entity.startsWith('camera.');
  useEffect(() => { if (!isCam && !live) return; const x = setInterval(() => setT(Date.now()), isCam ? 2000 : 15_000); return () => clearInterval(x); }, [isCam, live]);
  const src = (isCam ? 'api/camera/' + encodeURIComponent(entity) : 'api/media/' + encodeURIComponent(entity) + '/art') + keyQuery('t=' + t);
  return createPortal(
    <div className="rb-map" onClick={onClose} role="dialog" aria-label={title}>
      <div className="rb-map-box" onClick={(e) => e.stopPropagation()}>
        <div className="rb-map-h"><b>{title}</b><button className="rb-b ghost" onClick={onClose} aria-label="Zamknij"><Icon name="close" size={20} /></button></div>
        <img src={src} alt={title} className="p3-view" />
      </div>
    </div>, document.body);
};
