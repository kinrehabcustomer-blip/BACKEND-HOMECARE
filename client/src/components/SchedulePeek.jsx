import { useLayoutEffect, useRef, useState } from 'react';
import { initialsOf, toneOf } from './TeamAvatars.jsx';

/**
 * ส่วนล่างของการ์ด "ตารางกะ/ตารางนัด" ในหน้าเคส (แบบ A · ผู้ใช้เลือก 19 ธ.ค. 2569)
 *   กล่องเด่น "นัดถัดไป" (วัน · เวลา · ใครไป) + กะใกล้วันนี้ที่สุดอีกไม่กี่รายการพร้อมสถานะ
 * การ์ดสูงคงที่ — เดิมมีแค่แถบใช้ไปแล้ว ที่เหลือโล่ง · ตารางเต็มยังอยู่ที่ปุ่ม "นัดกะ/ลงนัด" บนหัวการ์ด
 *
 * visits = จาก api.listVisits (เรียงวัน/เวลาแล้ว · state คำนวณที่ server: scheduled/working/stale/done/missed/cancelled)
 * จำนวนแถวของรายการล่าง = เท่าที่ใส่ได้พอดีการ์ด (ผู้ใช้: "เนื้อหาต้อง fit กับขนาดการ์ด ห้ามย่อ" 19 ธ.ค. 2569)
 *   วัดที่เหลือจากขอบล่างของการ์ด (max-height ของ .clamp-card) แล้วตัดแถวที่ไม่พอทิ้งทั้งแถว
 *   การ์ดจึงไม่ล้นจนขึ้น "ดูทั้งหมด" — เคสที่มีแถวอนุมัติค่าจ้าง/ใช้ครบแพ็ก รายการก็สั้นลงเอง
 */
const WEEKDAY = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.'];
const MONTH = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const STATE_TEXT = {
  scheduled: 'นัดไว้',
  working: 'กำลังทำงาน',
  stale: 'ค้างเช็คเอาท์',
  done: 'เสร็จแล้ว',
  missed: 'ขาดงาน',
};

const utc = (d) => new Date(`${d}T00:00:00Z`);
const dayDiff = (d, today) => Math.round((utc(d) - utc(today)) / 864e5);
const timeOf = (v) =>
  v.planned_start ? `${v.planned_start.slice(0, 5)}${v.planned_end ? `–${v.planned_end.slice(0, 5)}` : ''}` : 'ไม่ระบุเวลา';
const relText = (n) => (n === 0 ? 'วันนี้' : n === 1 ? 'พรุ่งนี้' : n > 1 ? `อีก ${n} วัน` : `${-n} วันก่อน`);

/** ใครไปกะนี้ — พนักงาน (ชื่อเล่นก่อน) · พาร์ทเนอร์ · ยังไม่มีคน */
function whoOf(v) {
  if (v.assigned_to) {
    const [first_name = '', ...rest] = (v.assigned_name ?? '').split(' ');
    return {
      name: v.assigned_nickname || first_name || 'พนักงาน',
      initials: initialsOf({ first_name, last_name: rest.join(' ') }),
      tone: toneOf(v.assigned_to),
    };
  }
  if (v.partner_id) return { name: v.partner_name || 'พาร์ทเนอร์', initials: initialsOf({ first_name: v.partner_name ?? '' }), tone: 'pink' };
  return null;
}

const MAX_ROWS = 6;
const ROW_H = 34; // เดาไว้ก่อนวัดได้จริง (px) — แถวจริงสูงเท่ากันทุกแถว

export default function SchedulePeek({ visits, today, isPhysio }) {
  const [fit, setFit] = useState(MAX_ROWS);
  const rootRef = useRef(null);
  const nearRef = useRef(null);
  const rowH = useRef(ROW_H);

  /* วัดว่าใส่ได้กี่แถว: ขอบล่างที่ใช้ได้ = บนสุดของการ์ด + max-height − padding/เส้นล่าง
     ไม่ขึ้นกับจำนวนแถวที่โชว์อยู่ จึงขยายกลับได้เมื่อมีที่ (เช่นแถวอนุมัติค่าจ้างหายไป) */
  const measure = () => {
    const near = nearRef.current;
    const card = rootRef.current?.closest('.clamp-card');
    if (!near || !card) return;
    const cs = getComputedStyle(card);
    const maxH = parseFloat(cs.maxHeight);
    if (!Number.isFinite(maxH)) return;
    const limit = card.getBoundingClientRect().top + maxH - parseFloat(cs.paddingBottom) - parseFloat(cs.borderBottomWidth);
    const row = near.querySelector('li');
    if (row) rowH.current = row.getBoundingClientRect().height || rowH.current;
    const label = near.querySelector('.sp-label');
    const labelH = label ? label.getBoundingClientRect().height + parseFloat(getComputedStyle(label).marginBottom) : 20;
    const room = limit - near.getBoundingClientRect().top - labelH;
    const n = Math.max(0, Math.min(MAX_ROWS, Math.floor((room + 0.5) / rowH.current)));
    setFit((prev) => (prev === n ? prev : n));
  };
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    const card = rootRef.current?.closest('.clamp-card');
    if (!card || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => measure());
    ro.observe(card);
    for (const child of card.children) ro.observe(child);
    return () => ro.disconnect();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const live = visits.filter((v) => v.state !== 'cancelled');
  if (live.length === 0) return null;
  const next = live.find((v) => v.state === 'scheduled' && v.visit_date >= today) ?? null;

  /* รายการล่าง = กะที่ใกล้วันนี้ที่สุด (ทั้งก่อนและหลัง) ไม่รวมนัดถัดไป · แสดงใหม่ → เก่า */
  const near = live
    .filter((v) => v !== next)
    .map((v, i) => ({ v, i, d: Math.abs(dayDiff(v.visit_date, today)) }))
    .sort((a, b) => a.d - b.d || a.i - b.i)
    .slice(0, fit)
    .sort((a, b) => b.i - a.i)
    .map((x) => x.v);

  const unit = isPhysio ? 'นัด' : 'กะ';
  const nextWho = next && whoOf(next);
  const nd = next && utc(next.visit_date);

  return (
    <div className="sched-peek" ref={rootRef}>
      <div>
        <p className="sp-label">{isPhysio ? 'นัดถัดไป' : 'กะถัดไป'}</p>
        {next ? (
          <div className="sp-next">
            <span className="sp-date" aria-hidden="true">
              <small>{WEEKDAY[nd.getUTCDay()]}</small>
              <b>{nd.getUTCDate()}</b>
              <small>{MONTH[nd.getUTCMonth()]}</small>
            </span>
            <span className="sp-next-main">
              <b>{timeOf(next)}</b>
              <span className="sp-sub">
                {relText(dayDiff(next.visit_date, today))}
                {next.partner_id && !next.assigned_to && ' · ส่งให้พาร์ทเนอร์'}
              </span>
            </span>
            {nextWho ? (
              <span className="sp-who">
                <span className={`team-dot tone-${nextWho.tone}`} aria-hidden="true">{nextWho.initials}</span>
                <span className="sp-who-name">{nextWho.name}</span>
              </span>
            ) : (
              <span className="sp-who sp-who-none">ยังไม่มีคนไป</span>
            )}
          </div>
        ) : (
          <p className="sp-empty">ไม่มี{unit}ที่นัดไว้ข้างหน้า</p>
        )}
      </div>

      {/* กล่องนี้อยู่ตลอด (ถึงไม่มีแถว) — ใช้เป็นจุดวัดว่ารายการเริ่มตรงไหน */}
      <div ref={nearRef} className="sp-near">
        {near.length > 0 && (
        <>
          <p className="sp-label">{unit}ล่าสุด / ถัดไป</p>
          <ul className="sp-list">
            {near.map((v) => {
              const d = utc(v.visit_date);
              const who = whoOf(v);
              return (
                <li key={v.visit_id}>
                  <span className="sp-d">{d.getUTCDate()} {MONTH[d.getUTCMonth()]}</span>
                  <span className="sp-t">
                    {timeOf(v)}
                    {who && <> · {who.name}</>}
                  </span>
                  <span className={`sp-chip st-${v.state}`}>{STATE_TEXT[v.state] ?? v.state}</span>
                </li>
              );
            })}
          </ul>
        </>
        )}
      </div>
    </div>
  );
}
