import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { useToast } from '../toast.jsx';
import { useConfirm } from './ConfirmDialog.jsx';
import LineIcon from './LineIcon.jsx';
import TimeSelect from './TimeSelect.jsx';
import { POSITION_LABELS, THERAPY_POSITIONS, formatDate, todayTH } from '../labels.js';
import { useScrollLock } from '../lib/scrollLock.js';
import { useSheetSwipe } from '../lib/sheetSwipe.js';
import { caseCode } from '../lib/patientCode.js';
import { useAuth } from '../auth.jsx';

/**
 * นักกายภาพเสนอเวลาที่สะดวกรับงาน → แอดมินยืนยัน (ผู้ใช้ขอ 30 พ.ย. 2569 · server/src/cases/proposals.js)
 *   ProposeDialog          ฟอร์มของนักกายภาพ (หน้าเคส/ตารางงานของฉัน) — ส่งแล้วขึ้น "รออนุมัติ"
 *   MyProposalList         ข้อเสนอของฉันในเคสนั้น (ถอนได้เฉพาะที่ยังรอ)
 *   ProposalReview         แผงของแอดมิน แยกตามนักกายภาพ — ยืนยัน = ลงนัดให้คนนั้นทันที · ไม่อนุมัติต้องบอกเหตุผล
 *   PendingProposalsModal  รายการรออนุมัติทั้งระบบ (หน้าตารางงาน/กระดิ่ง)
 * ญาติไม่เห็นข้อเสนอ — แอดมินคุยกับญาตินอกระบบ แล้วกดยืนยันช่วงที่ตกลงกันได้
 */

/** นักกายภาพ/กิจกรรมบำบัด/อรรถบำบัดของ KIN (ไม่ใช่พาร์ทเนอร์) — เงื่อนไขเดียวกับ canPropose ฝั่ง server */
export const canProposeTimes = (user) => Boolean(user && THERAPY_POSITIONS.includes(user.position) && !user.partner_id);

export const PROPOSAL_STATUS = { pending: 'รออนุมัติ', approved: 'อนุมัติแล้ว', rejected: 'ไม่อนุมัติ', expired: 'เลยวันแล้ว' };

/** ตัวอักษรแรกของชื่อ — ข้ามสระหน้า (เ แ โ ใ ไ) ไม่งั้น "เทส" ได้ "เ" */
const initialOf = (name) => (String(name ?? '').replace(/^[เแโใไ]+/, '') || '?').slice(0, 1);
const timeOf = (p) => `${p.planned_start}–${p.planned_end}`;
const personOf = (p) => `${p.first_name ?? ''}${p.nickname ? ` (${p.nickname})` : ''}`.trim() || p.employee_id;

/** ช่วงเวลายอดนิยมของนัดกายภาพ (ชุดเดียวกับหน้าลงนัดของแอดมิน) */
const PRESETS = [
  ['09:00', '10:00'],
  ['10:00', '11:00'],
  ['13:00', '14:00'],
  ['15:00', '16:00'],
  ['17:00', '18:00'],
];

const WEEKDAYS = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];
const MONTHS = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
const MAX_AHEAD = 120; // ตรงกับ MAX_PROPOSAL_DAYS_AHEAD ฝั่ง server
const MAX_SLOTS = 31;
const MONTHS_SHORT = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const SHOW_FIRST = 3; // แผงยืนยันของแอดมิน: ช่วงที่โชว์ก่อนกด "ดูอีก"
const pad = (n) => String(n).padStart(2, '0');
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const toMin = (t) => (t ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)) : null);
const toHHMM = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
/** เปลี่ยนเวลาเริ่ม = เลื่อนเวลาจบตาม โดยคงความยาวเดิม (ไม่มี/ไม่ถูก = 1 ชม.) · ไม่เกิน 23:55 */
const endAfter = (oldStart, oldEnd, newStart) => {
  if (!newStart) return oldEnd;
  const s0 = toMin(oldStart);
  const e0 = toMin(oldEnd);
  const len = s0 != null && e0 != null && e0 > s0 ? e0 - s0 : 60;
  return toHHMM(Math.min(toMin(newStart) + len, 23 * 60 + 55));
};

/** '1 ธันวาคม 2569' — วันที่เต็มอ่านง่ายในรายการสรุป */
const dayName = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y + 543}`;
};

/* ---------- ฝั่งนักกายภาพ ---------- */

/**
 * ฟอร์มเสนอเวลา — แตะวันในปฏิทินได้หลายวัน แล้วเลือกช่วงเวลาเดียวใช้กับทุกวันที่เลือก (ผู้ใช้ขอเป็นตารางปฏิทิน 30 พ.ย. 2569)
 * ต่างเวลากันส่งแยกรอบ · ในปฏิทินเห็นนัดที่มีอยู่แล้ว (จุดทอง) กับช่วงที่เสนอค้างไว้ (จุดม่วง) ของเคสนั้น
 * cases = เคสที่เลือกได้ (จากตารางงาน) · caseId = ล็อกเคสไว้ (จากหน้าเคส) · date = วันที่เลือกไว้ให้ก่อน
 */
export function ProposeDialog({ cases = [], caseId = null, date = null, onClose, onSaved }) {
  const toast = useToast();
  const sheetRef = useSheetSwipe(onClose);
  useScrollLock();
  const me = useAuth()?.user?.employee_id ?? null;
  const today = todayTH();
  const last = addDays(today, MAX_AHEAD);
  const first = date && date >= today && date <= last ? date : null;
  const [pick, setPick] = useState(caseId ?? (cases.length === 1 ? cases[0].case_id : ''));
  // วันที่เลือก → เวลาของวันนั้น { start, end } — ตั้งต้นใช้เวลารวมด้านล่าง แก้รายวันได้ในรายการ
  const [days, setDays] = useState(() => new Map(first ? [[first, { start: '09:00', end: '10:00' }]] : []));
  const [editing, setEditing] = useState(first); // วันที่กำลังตั้งเวลา (แผงเวลาแก้ของวันนี้) · null = ตั้งทุกวัน
  const timeRef = useRef(null);
  const [view, setView] = useState(() => (first ?? today).slice(0, 7)); // 'YYYY-MM' ที่กำลังดู
  const [start, setStart] = useState('09:00');
  const [end, setEnd] = useState('10:00');
  const [note, setNote] = useState('');
  const [marks, setMarks] = useState({ visits: new Map(), pending: new Map() });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    const onKeyDown = (e) => e.key === 'Escape' && !busy && onClose();
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose, busy]);

  /* นัดของฉัน + ที่เสนอค้างไว้ในเคสที่เลือก — ไว้ทำจุดบนปฏิทิน กันเสนอซ้ำวันที่มีนัดอยู่แล้ว */
  useEffect(() => {
    if (!pick) return undefined;
    let off = false;
    Promise.all([api.myCase(pick), api.myProposals({ case_id: pick })])
      .then(([c, ps]) => {
        if (off) return;
        const group = (rows, keep) => {
          const m = new Map();
          for (const r of rows.filter(keep)) m.set(r.visit_date, [...(m.get(r.visit_date) ?? []), r]);
          return m;
        };
        setMarks({
          visits: group(c.visits ?? [], (v) => v.assigned_to === me && v.status !== 'cancelled'),
          pending: group(ps, (p) => p.status === 'pending'),
        });
      })
      .catch(() => !off && setMarks({ visits: new Map(), pending: new Map() }));
    return () => { off = true; };
  }, [pick, me]);

  const [vy, vm] = view.split('-').map(Number);
  const lead = new Date(vy, vm - 1, 1).getDay();
  const total = new Date(vy, vm, 0).getDate();
  const canPrev = view > today.slice(0, 7);
  const canNext = view < last.slice(0, 7);
  const shift = (delta) => {
    const d = new Date(vy, vm - 1 + delta, 1);
    setView(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`);
  };
  const remove = (iso) => {
    setDays((cur) => { const next = new Map(cur); next.delete(iso); return next; });
    setEditing((e) => (e === iso ? null : e));
  };
  /* แตะวันว่าง = เลือก (ใช้เวลาล่าสุด) แล้วตั้งเวลาของวันนั้นต่อได้เลย · แตะวันที่เลือกไว้ = สลับมาตั้งเวลาวันนั้น · แตะซ้ำ = เอาออก */
  const tapDay = (iso) => {
    if (!days.has(iso)) {
      if (days.size >= MAX_SLOTS) return setError(`เสนอได้ครั้งละไม่เกิน ${MAX_SLOTS} วัน`);
      setDays((cur) => new Map(cur).set(iso, { start, end }));
      setEditing(iso);
    } else if (editing !== iso) setEditing(iso);
    else remove(iso);
  };
  /* เลือกเวลารวม = ใช้กับทุกวันที่เลือกไว้ (และวันที่แตะเพิ่มต่อจากนี้) */
  const setAll = (s, e) => {
    setStart(s);
    setEnd(e);
    setDays((cur) => new Map([...cur].map(([d]) => [d, { start: s, end: e }])));
  };
  const setOne = (iso, patch) => setDays((cur) => new Map(cur).set(iso, { ...cur.get(iso), ...patch }));
  const active = editing && days.has(editing) ? editing : null;
  const cur = active ? days.get(active) : { start, end };
  /* แผงเวลา: มีวันที่กำลังตั้ง = แก้เฉพาะวันนั้น (วันที่แตะต่อจากนี้ใช้เวลานี้ตั้งต้น) · ไม่มี = ตั้งทุกวันที่เลือก */
  const applyTime = (s2, e2) => {
    if (active) {
      setOne(active, { start: s2, end: e2 });
      setStart(s2);
      setEnd(e2);
    } else setAll(s2, e2);
  };
  const focusDay = (iso) => {
    setEditing(iso);
    requestAnimationFrame(() => timeRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  };
  const picked = [...days.keys()].sort();
  const sameTime = picked.length > 0 && picked.every((d) => days.get(d).start === days.get(picked[0]).start && days.get(d).end === days.get(picked[0]).end);
  const badTime = picked.find((d) => { const t = days.get(d); return !t.start || !t.end || t.start >= t.end; });

  const problem = !pick
    ? 'เลือกเคสก่อน'
    : picked.length === 0
      ? 'แตะวันในปฏิทินอย่างน้อย 1 วัน'
      : badTime
        ? `${dayName(badTime)}: เวลาจบต้องหลังเวลาเริ่ม`
        : null;

  async function submit(e) {
    e.preventDefault();
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      const res = await api.proposeTimes(pick, { slots: picked.map((d) => ({ date: d, ...days.get(d) })), note: note.trim() || null });
      toast(
        res.added
          ? `ส่งให้แอดมินแล้ว ${res.added} วัน · รออนุมัติ${res.skipped ? ` (ข้าม ${res.skipped} วันที่เสนอ/มีนัดเวลานี้อยู่แล้ว)` : ''}`
          : 'ทุกวันที่เลือกเสนอเวลานี้ไว้แล้ว หรือมีนัดเวลานี้อยู่แล้ว',
      );
      onSaved?.(res);
      onClose();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop modal-stacked" onClick={(e) => { e.stopPropagation(); if (!busy) onClose(); }}>
      <form
        className="modal modal-narrow is-subsheet propose-modal"
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        onSubmit={submit}
      >
        <header className="modal-head">
          <div>
            <h2>เสนอเวลาที่สะดวก</h2>
            <p className="muted">แตะวันที่สะดวก แล้วเลือกเวลา — ส่งให้แอดมินยืนยันกับญาติ (ระหว่างนี้ขึ้น “รออนุมัติ”)</p>
          </div>
          <button type="button" className="modal-close" onClick={onClose} aria-label="ปิด">×</button>
        </header>

        <div className="modal-body propose-body">
          {!caseId && (
            <label className="propose-case">
              <span className="field-label">เคส</span>
              {cases.length === 0 ? (
                <p className="notice">ยังไม่มีเคสที่คุณผูกอยู่ — เสนอเวลาได้เฉพาะเคสที่แอดมินจับคู่ให้คุณแล้ว</p>
              ) : (
                <select value={pick} onChange={(e) => setPick(e.target.value)} required>
                  <option value="" disabled>เลือกเคส…</option>
                  {cases.map((c) => (
                    <option key={c.case_id} value={c.case_id}>{c.client_name} · {caseCode(c.case_id)}</option>
                  ))}
                </select>
              )}
            </label>
          )}

          <div className="propose-cal-wrap">
            <div className="propose-cal-nav">
              <button type="button" className="btn tiny" onClick={() => shift(-1)} disabled={!canPrev} aria-label="เดือนก่อนหน้า">
                <LineIcon name="chevron-left" className="text-ico" />
              </button>
              <strong>{MONTHS[vm - 1]} {vy + 543}</strong>
              <button type="button" className="btn tiny" onClick={() => shift(1)} disabled={!canNext} aria-label="เดือนถัดไป">
                <LineIcon name="chevron-right" className="text-ico" />
              </button>
            </div>
            <div className="propose-cal" role="grid" aria-label="เลือกวันที่สะดวก">
              {WEEKDAYS.map((w, i) => (
                <span key={w} className={`propose-cal-head ${i === 0 || i === 6 ? 'is-weekend' : ''}`}>{w}</span>
              ))}
              {Array.from({ length: lead }, (_, i) => <span key={`b${i}`} className="propose-cal-day is-blank" />)}
              {Array.from({ length: total }, (_, i) => {
                const iso = `${view}-${pad(i + 1)}`;
                const off = iso < today || iso > last;
                const on = days.has(iso);
                const visits = marks.visits.get(iso);
                const pending = marks.pending.get(iso);
                const tip = [
                  visits && `มีนัดแล้ว ${visits.map((v) => [v.planned_start, v.planned_end].filter(Boolean).join('–') || 'ไม่ระบุเวลา').join(', ')}`,
                  pending && `เสนอไว้แล้ว ${pending.map(timeOf).join(', ')}`,
                ].filter(Boolean).join(' · ');
                return (
                  <button
                    key={iso}
                    type="button"
                    className={['propose-cal-day', on && 'is-on', active === iso && 'is-active', off && 'is-off', iso === today && 'is-today'].filter(Boolean).join(' ')}
                    disabled={off}
                    aria-pressed={on}
                    title={tip || undefined}
                    onClick={() => tapDay(iso)}
                  >
                    <span>{i + 1}</span>
                    {on && <small className="propose-cal-time">{days.get(iso).start}</small>}
                    {!on && (visits || pending) && (
                      <span className="propose-cal-dots" aria-hidden="true">
                        {visits && <i className="is-visit" />}
                        {pending && <i className="is-pending" />}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <p className="propose-cal-hint muted">แตะวันเพื่อเลือก · แตะวันที่เลือกไว้เพื่อตั้งเวลาของวันนั้น · แตะซ้ำเพื่อเอาออก</p>
            <div className="propose-cal-legend muted">
              <span><i className="propose-key is-on" /> เลือกแล้ว</span>
              <span><i className="propose-key is-visit" /> มีนัดแล้ว</span>
              <span><i className="propose-key is-pending" /> เสนอไว้ (รออนุมัติ)</span>
            </div>
          </div>

          <div className={`propose-time-box ${active ? 'is-day' : ''}`} ref={timeRef}>
            <div className="propose-time-head">
              {active ? (
                <span className="propose-time-title">
                  <LineIcon name="clock" className="text-ico" />
                  ตั้งเวลา <strong>{WEEKDAYS[new Date(`${active}T00:00:00`).getDay()]}. {dayName(active)}</strong>
                </span>
              ) : (
                <span className="field-label">{picked.length ? `ตั้งเวลาเดียวกันทุกวันที่เลือก (${picked.length} วัน)` : 'เวลาตั้งต้น — วันที่แตะจะใช้เวลานี้'}</span>
              )}
              {active && <button type="button" className="btn tiny" onClick={() => setEditing(null)}>เสร็จ</button>}
            </div>
            <div className="time-chips propose-presets" role="group" aria-label="เวลาที่ใช้บ่อย">
              {PRESETS.map(([s2, e2]) => (
                <button
                  key={s2}
                  type="button"
                  className={`btn tiny ${cur.start === s2 && cur.end === e2 && (active || picked.length === 0 || sameTime) ? 'primary' : ''}`}
                  onClick={() => applyTime(s2, e2)}
                >
                  {s2}–{e2}
                </button>
              ))}
            </div>
            <span className="propose-time">
              <span className="muted">หรือกำหนดเอง</span>
              <TimeSelect value={cur.start} onChange={(v) => applyTime(v, endAfter(cur.start, cur.end, v))} label="เริ่ม" />
              <span aria-hidden="true">–</span>
              <TimeSelect value={cur.end} onChange={(v) => applyTime(cur.start, v)} label="ถึง" />
            </span>
            {active && (
              <div className="propose-time-actions">
                {picked.length > 1 && (
                  <button type="button" className="btn tiny" onClick={() => setAll(cur.start, cur.end)}>
                    ใช้ {cur.start}–{cur.end} กับทุกวัน ({picked.length})
                  </button>
                )}
                <button type="button" className="btn tiny danger-ghost" onClick={() => remove(active)}>เอาวันนี้ออก</button>
              </div>
            )}
          </div>

          {/* สรุปวันนัดที่จะเสนอ — แถวละวัน: วัน · วันที่ · เวลา (แตะเวลาเพื่อแก้เฉพาะวันนั้น) · เอาออก */}
          <div className="propose-picked">
            <div className="propose-picked-head">
              <span className="field-label">
                {picked.length ? <>วันที่จะเสนอ <strong>{picked.length}</strong> วัน{sameTime && <> · {days.get(picked[0]).start}–{days.get(picked[0]).end} น.</>}</> : 'วันที่จะเสนอ'}
              </span>
              {picked.length > 1 && (
                <button type="button" className="btn tiny ghost" onClick={() => { setDays(new Map()); setEditing(null); }}>ล้างทั้งหมด</button>
              )}
            </div>
            {picked.length === 0 ? (
              <p className="propose-empty muted">ยังไม่ได้เลือกวัน — แตะวันในปฏิทินด้านบน</p>
            ) : (
              <ol className="propose-picked-list">
                {picked.map((d) => {
                  const t = days.get(d);
                  const wd = new Date(`${d}T00:00:00`).getDay();
                  const clash = (marks.visits.get(d) ?? []).map((v) => [v.planned_start, v.planned_end].filter(Boolean).join('–') || 'ไม่ระบุเวลา');
                  const dup = (marks.pending.get(d) ?? []).map(timeOf);
                  const bad = !t.start || !t.end || t.start >= t.end;
                  return (
                    <li key={d} className={`propose-pick ${bad ? 'is-bad' : ''} ${active === d ? 'is-active' : ''}`}>
                      <span className={`propose-pick-wd wd-${wd}`}>{WEEKDAYS[wd]}</span>
                      <span className="propose-pick-date">{dayName(d)}</span>
                      <button
                        type="button"
                        className={`propose-pick-time ${active === d ? 'is-open' : ''}`}
                        onClick={() => focusDay(d)}
                        title="ตั้งเวลาเฉพาะวันนี้"
                      >
                        <LineIcon name="clock" className="text-ico" />
                        {t.start}–{t.end}
                        <LineIcon name="edit" className="text-ico propose-pick-edit" />
                      </button>
                      <button type="button" className="propose-pick-x" onClick={() => remove(d)} aria-label={`เอา ${formatDate(d)} ออก`}>
                        <LineIcon name="close" className="text-ico" />
                      </button>
                      {bad && <span className="propose-pick-note is-bad">เวลาจบต้องหลังเวลาเริ่ม</span>}
                      {clash.length > 0 && <span className="propose-pick-note">มีนัดวันนี้แล้ว {clash.join(', ')} น.</span>}
                      {dup.length > 0 && <span className="propose-pick-note">เคยเสนอวันนี้ไว้แล้ว {dup.join(', ')} น. (รออนุมัติ)</span>}
                    </li>
                  );
                })}
              </ol>
            )}
          </div>

          <label className="propose-note">
            <span className="field-label">หมายเหตุถึงแอดมิน (ไม่บังคับ)</span>
            <textarea rows={2} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder="เช่น ช่วงเช้าสะดวกที่สุด" />
          </label>
          {error && <p className="error">{error}</p>}
        </div>

        <footer className="modal-foot">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>ยกเลิก</button>
          <button type="submit" className="btn primary" disabled={busy || (cases.length === 0 && !caseId)}>
            {busy ? 'กำลังส่ง…' : `ส่งให้แอดมิน (${picked.length})`}
          </button>
        </footer>
      </form>
    </div>
  );
}

/** ข้อเสนอของฉันในเคสหนึ่ง — รออนุมัติถอนได้ · ไม่อนุมัติเห็นเหตุผล */
export function MyProposalList({ items, onChanged }) {
  const toast = useToast();
  const ask = useConfirm();
  const [busy, setBusy] = useState(null);
  if (!items?.length) return null;

  async function withdraw(p) {
    if (!(await ask({ title: 'ถอนข้อเสนอนี้?', detail: `${formatDate(p.visit_date)} · ${timeOf(p)}`, confirmLabel: 'ถอนข้อเสนอ', danger: true }))) return;
    setBusy(p.proposal_id);
    try {
      await api.withdrawProposal(p.proposal_id);
      toast('ถอนข้อเสนอแล้ว');
      onChanged?.();
    } catch (err) {
      toast(err.message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <ul className="proposal-list">
      {items.map((p) => (
        <li key={p.proposal_id} className={`proposal-item is-${p.status}`}>
          <span className="proposal-when">
            <strong>{formatDate(p.visit_date)}</strong>
            <span className="proposal-time">{timeOf(p)} น.</span>
          </span>
          <span className={`badge proposal-${p.status}`}>{PROPOSAL_STATUS[p.status]}</span>
          {p.status === 'pending' && (
            <button type="button" className="btn tiny danger-ghost" disabled={busy === p.proposal_id} onClick={() => withdraw(p)}>
              ถอน
            </button>
          )}
          {p.status === 'rejected' && p.reject_reason && <span className="proposal-sub">เหตุผล: {p.reject_reason}</span>}
          {p.note && <span className="proposal-sub">หมายเหตุ: {p.note}</span>}
        </li>
      ))}
    </ul>
  );
}

/* ---------- ฝั่งแอดมิน ---------- */

/**
 * ข้อเสนอที่รออนุมัติของเคสเดียว แยกกลุ่มตามนักกายภาพ (เคสหลายคน = ต่างคนต่างเสนอ)
 * onChanged(result) — result = ผลจาก approve (มี visits ล่าสุดของเคส) หรือ null หลังไม่อนุมัติ
 */
export function ProposalReview({ caseId, items, onChanged, compact = false }) {
  const toast = useToast();
  const ask = useConfirm();
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(() => new Set()); // นักกายภาพที่กาง "ดูอีก" ไว้
  const toggleMore = (id) => setExpanded((cur) => { const next = new Set(cur); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const today = todayTH();
  const groups = useMemo(() => {
    const map = new Map();
    for (const p of items ?? []) map.set(p.employee_id, [...(map.get(p.employee_id) ?? []), p]);
    return [...map.values()];
  }, [items]);
  if (!groups.length) return null;

  async function approve(list) {
    setBusy(true);
    let last = null;
    let done = 0;
    try {
      for (const p of list) {
        last = await api.approveProposal(caseId, p.proposal_id);
        done += 1;
      }
      const p = list[0];
      toast(
        list.length > 1
          ? `ยืนยัน ${done} ช่วงแล้ว — ลงนัดให้ ${personOf(p)} เรียบร้อย`
          : `ยืนยันแล้ว — ลงนัด ${formatDate(p.visit_date)} ${timeOf(p)} ให้ ${personOf(p)}${last?.conflicts?.length ? ' (ชนกับงานอื่นของคนนี้ — ตรวจตารางอีกครั้ง)' : ''}`,
      );
    } catch (err) {
      toast(done ? `ยืนยันได้ ${done} ช่วง แล้วติด: ${err.message}` : err.message);
    } finally {
      setBusy(false);
      onChanged?.(last);
    }
  }

  /* ยืนยันทั้งหมด = ลงนัดหลายครั้งในทีเดียว — ถามยืนยันพร้อมรายการวัน/เวลาก่อนเสมอ (ผู้ใช้ขอ 1 ธ.ค. 2569) */
  async function approveAll(list) {
    const ok = await ask({
      title: `ยืนยันทั้งหมด ${list.length} ช่วงของ ${personOf(list[0])}?`,
      detail: 'ระบบจะลงเป็นนัดของนักกายภาพคนนี้ทุกช่วงด้านล่างทันที (นับจำนวนครั้งของแพ็ก และแจ้งเตือนนัดตามปกติ)',
      items: list.map((p) => `${formatDate(p.visit_date)} · ${timeOf(p)} น.${p.clash ? ' — ชนกับนัดอื่นของคนนี้' : ''}`),
      itemsTone: list.some((p) => p.clash) ? 'warn' : undefined,
      confirmLabel: `ยืนยันและลงนัด ${list.length} ช่วง`,
      cancelLabel: 'ยังไม่ยืนยัน',
    });
    if (ok) approve(list);
  }

  async function reject(p) {
    const reason = await ask({
      title: `ไม่อนุมัติ ${formatDate(p.visit_date)} · ${timeOf(p)}?`,
      detail: `${personOf(p)} จะเห็นเหตุผลนี้ในแจ้งเตือนและหน้าเคส`,
      input: { label: 'เหตุผล', placeholder: 'เช่น ญาติไม่สะดวกช่วงนี้ ขอเป็นช่วงบ่าย', required: true },
      confirmLabel: 'ไม่อนุมัติ',
      danger: true,
    });
    if (reason == null) return;
    setBusy(true);
    try {
      await api.rejectProposal(caseId, p.proposal_id, reason);
      toast('ไม่อนุมัติแล้ว — แจ้งนักกายภาพในแอปแล้ว');
    } catch (err) {
      toast(err.message);
    } finally {
      setBusy(false);
      onChanged?.(null);
    }
  }

  return (
    <div className={`proposal-review ${compact ? 'is-compact' : ''}`}>
      {groups.map((list) => {
        const head = list[0];
        const open = list.filter((p) => p.visit_date >= today);
        // รายการยาว: โชว์ 3 ช่วงแรก ที่เหลือกด "ดูอีก" — ไม่ดันปฏิทิน/รายการนัดตกจอ (ผู้ใช้ขอ 1 ธ.ค. 2569)
        const long = list.length > SHOW_FIRST + 1;
        const shown = long && !expanded.has(head.employee_id) ? list.slice(0, SHOW_FIRST) : list;
        return (
          <div key={head.employee_id} className="proposal-group">
            <div className="proposal-group-head">
              <span className="proposal-avatar" aria-hidden="true">{initialOf(head.nickname || head.first_name)}</span>
              <span className="proposal-person">
                <strong>{personOf(head)}</strong>
                <span className="muted">
                  {[POSITION_LABELS[head.position], `เสนอ ${list.length} ช่วง`].filter(Boolean).join(' · ')}
                </span>
              </span>
              {open.length > 1 && (
                <button type="button" className="btn tiny proposal-all" disabled={busy} onClick={() => approveAll(open)}>
                  <LineIcon name="check" className="text-ico" /> ยืนยันทั้งหมด ({open.length})
                </button>
              )}
            </div>
            <ul className="proposal-list proposal-rows">
              {shown.map((p) => {
                const past = p.visit_date < today;
                const [, mo, dd] = p.visit_date.split('-').map(Number);
                return (
                  <li key={p.proposal_id} className={`proposal-row ${past ? 'is-past' : ''} ${p.clash ? 'is-clash' : ''}`}>
                    <span className="proposal-tile" title={formatDate(p.visit_date)}>
                      <small>{WEEKDAYS[new Date(`${p.visit_date}T00:00:00`).getDay()]}.</small>
                      <b>{dd}</b>
                      <small>{MONTHS_SHORT[mo - 1]}</small>
                    </span>
                    <span className="proposal-main">
                      <span className="proposal-row-time">{timeOf(p)} น.</span>
                      {past && <span className="proposal-sub is-warn">เลยวันที่เสนอแล้ว</span>}
                      {!past && p.clash && <span className="proposal-sub is-warn">ชนกับนัดอื่นของคนนี้</span>}
                      {p.note && <span className="proposal-sub">“{p.note}”</span>}
                    </span>
                    <span className="proposal-actions">
                      <button type="button" className="btn tiny primary" disabled={busy || past} onClick={() => approve([p])} title={past ? 'วันที่เสนอผ่านไปแล้ว' : 'ลงนัดให้นักกายภาพคนนี้ทันที'}>
                        ยืนยัน
                      </button>
                      <button type="button" className="btn tiny danger-ghost" disabled={busy} onClick={() => reject(p)}>
                        ไม่อนุมัติ
                      </button>
                    </span>
                  </li>
                );
              })}
            </ul>
            {long && (
              <button type="button" className="proposal-more" onClick={() => toggleMore(head.employee_id)}>
                {expanded.has(head.employee_id) ? 'ย่อรายการ' : `ดูอีก ${list.length - SHOW_FIRST} ช่วง`}
                <LineIcon name={expanded.has(head.employee_id) ? 'arrow-up' : 'arrow-down'} className="text-ico" />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** ส่วนในหน้าตารางนัดของเคส (CaseVisits) — โหลดเองจาก caseId · ไม่มีรายการ = ไม่วาดอะไร */
export function CaseProposals({ caseId, onApproved }) {
  const [items, setItems] = useState([]);
  // ตั้งต้นพับไว้ (ผู้ใช้ขอ 1 ธ.ค. 2569) — เห็นแค่หัวการ์ด + จำนวนรออนุมัติ กด "แสดง" เพื่อกางรายการ
  const [open, setOpen] = useState(false);
  const load = useCallback(() => {
    api.pendingProposals(caseId).then(setItems).catch(() => {});
  }, [caseId]);
  useEffect(() => { load(); }, [load]);
  if (!items.length) return null;
  const people = new Set(items.map((p) => p.employee_id)).size;
  return (
    <section className={`case-proposals ${open ? 'is-open' : ''}`}>
      <header className="cp-head">
        <span className="cp-icon" aria-hidden="true"><LineIcon name="clock" /></span>
        <div className="cp-head-text">
          <h4 className="cp-title">
            เวลาที่นักกายภาพเสนอ <span className="badge proposal-pending">รออนุมัติ {items.length} ช่วง</span>
          </h4>
          <p className="cp-hint">
            {people > 1 ? `${people} คน · ` : ''}คุยกับญาติแล้วกดยืนยันช่วงที่ตกลงกัน — ยืนยันแล้วลงเป็นนัดของนักกายภาพคนนั้นทันที
          </p>
        </div>
        <button type="button" className="btn tiny cp-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {open ? 'ซ่อน' : 'แสดง'}
        </button>
      </header>
      {open && (
        <ProposalReview
          caseId={caseId}
          items={items}
          compact
          onChanged={(res) => {
            load();
            if (res) onApproved?.(res);
          }}
        />
      )}
    </section>
  );
}

/** รายการรออนุมัติทั้งระบบ — แยกตามเคส แล้วตามนักกายภาพ (หน้าตารางงาน · ลิงก์จากกระดิ่ง) */
export function PendingProposalsModal({ onClose, onChanged }) {
  const sheetRef = useSheetSwipe(onClose);
  useScrollLock();
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(() => {
    api.pendingProposals().then((rows) => { setItems(rows); setError(null); }).catch((e) => setError(e.message));
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const onKeyDown = (e) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const byCase = useMemo(() => {
    const map = new Map();
    for (const p of items ?? []) map.set(p.case_id, [...(map.get(p.case_id) ?? []), p]);
    return [...map.values()];
  }, [items]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-narrow is-subsheet proposals-modal" ref={sheetRef} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <div>
            <h2>เวลาที่นักกายภาพเสนอ</h2>
            <p className="muted">
              {items ? `รออนุมัติ ${items.length} ช่วง` : 'กำลังโหลด…'} · ยืนยันแล้วลงเป็นนัดของนักกายภาพคนนั้นทันที
            </p>
          </div>
          <button type="button" className="modal-close" onClick={onClose} aria-label="ปิด">×</button>
        </header>
        <div className="modal-body">
          {error && <p className="error">{error}</p>}
          {items?.length === 0 && <p className="notice">ไม่มีเวลาที่รออนุมัติ</p>}
          {byCase.map((list) => (
            <section key={list[0].case_id} className="proposal-case">
              <h3 className="proposal-case-head">
                {list[0].client_name} <span className="mono muted">{caseCode(list[0].case_id)}</span>
              </h3>
              <ProposalReview
                caseId={list[0].case_id}
                items={list}
                onChanged={() => { load(); onChanged?.(); }}
              />
            </section>
          ))}
        </div>
        <footer className="modal-foot">
          <button type="button" className="btn primary" onClick={onClose}>ปิด</button>
        </footer>
      </div>
    </div>
  );
}
