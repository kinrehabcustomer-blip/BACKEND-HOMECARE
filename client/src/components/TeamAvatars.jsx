import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { POSITION_LABELS } from '../labels.js';
import { formatPhone } from '../lib/phone.js';
import { placeAround } from '../lib/popover.js';

/**
 * ทีมดูแลของเคสเป็นวงกลมอักษรย่อซ้อนกัน (ตารางเคสแบบ B · ผู้ใช้เลือก 19 ธ.ค. 2569)
 * "ตรงรูปพนักงานที่รับต้องสามารถคลิกดูได้ด้วย" — กดแล้วกางแผงรายชื่อ: ชื่อเต็ม · รหัส · ตำแหน่ง · เบอร์ · ลิงก์หน้าพนักงาน
 *
 * people = [{ key, employee_id?, first_name, last_name, position?, phone?, tag? }]
 *   tag = ป้ายเล็กท้ายชื่อ (คนหลัก / กายภาพ / พาร์ทเนอร์) · ไม่มี employee_id (พาร์ทเนอร์) = ไม่มีลิงก์
 * ทั้งแถวของตารางเป็นปุ่มเปิดเคส — ทุกคลิกในนี้ stopPropagation ไม่ให้เปิดเคสตามไปด้วย
 * แผง portal ไป body (การ์ดรายการตัดของที่ล้นขอบ) · กดที่อื่น / Esc / เลื่อนหน้า = ปิด
 */
const MAX_SHOWN = 3;

/* สีวงกลมจากรหัสพนักงาน — คนเดิมได้สีเดิมทุกแถว จำกันได้ด้วยสายตา (โทนจางชุดเดียวกับป้ายสถานะ) */
const TONES = ['blue', 'green', 'pink', 'gold', 'purple', 'teal'];
export function toneOf(seed = '') {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return TONES[h % TONES.length];
}

/* อักษรย่อ = ตัวแรกของชื่อ + ตัวแรกของนามสกุล · ข้ามสระหน้า (เ แ โ ใ ไ) ไม่งั้น "เพ็ญ" ได้ "เ" */
const LEAD_VOWEL = /^[เแโใไ]/;
const firstLetter = (s = '') => (s.trim().replace(LEAD_VOWEL, '')[0] ?? '');
export const initialsOf = (p) => `${firstLetter(p.first_name)}${firstLetter(p.last_name)}` || '?';

export default function TeamAvatars({ people, canOpenEmployee = false }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const btnRef = useRef(null);
  const panelRef = useRef(null);
  const panelId = useId();

  /* วางแผง: รอบแรกแผงยังไม่มีบนจอ วัดความสูงไม่ได้ — render แบบซ่อน (ready: false) แล้ววัดอีกรอบ
     ค่อยเลือกว่าจะกางลงหรือกางขึ้น (แถวล่างของจอ) แล้วโชว์ — ผู้ใช้ไม่เห็นแผงกระโดด */
  const place = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    const panel = panelRef.current;
    setPos({ ...placeAround(r, panel ? panel.scrollHeight : 0, { maxWidth: 384 }), ready: !!panel });
  };
  useLayoutEffect(() => {
    if (open && pos && !pos.ready) place();
  });

  useEffect(() => {
    if (!open) {
      setPos(null);
      return undefined;
    }
    place();
    const onDown = (e) => {
      if (!panelRef.current?.contains(e.target) && !btnRef.current?.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      btnRef.current?.focus();
    };
    const close = (e) => {
      if (!panelRef.current?.contains(e.target)) setOpen(false); // เลื่อนรายชื่อในแผงเอง (แผงสูงเกินที่ว่าง) ไม่ใช่เลื่อนหน้า
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', close, true); // แผง fixed — เลื่อนตารางแล้วแผงลอยค้างผิดที่ ปิดไปเลยดีกว่า
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);

  if (!people?.length) return <span className="muted">—</span>;

  const shown = people.slice(0, MAX_SHOWN);
  const more = people.length - shown.length;
  const names = people.map((p) => `${p.first_name} ${p.last_name ?? ''}`.trim()).join(', ');

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="team-stack"
        aria-label={`ทีมดูแล ${people.length} คน: ${names} — กดเพื่อดูรายละเอียด`}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={names}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onKeyDown={(e) => e.stopPropagation() /* Enter/Space ของแถวต้องไม่เปิดเคส */}
      >
        {shown.map((p) => (
          <span key={p.key} className={`team-dot tone-${toneOf(p.employee_id ?? p.key)}`} aria-hidden="true">
            {initialsOf(p)}
          </span>
        ))}
        {more > 0 && <span className="team-dot is-more" aria-hidden="true">+{more}</span>}
      </button>

      {open && pos && createPortal(
        <div
          ref={panelRef}
          id={panelId}
          className="team-pop"
          role="dialog"
          aria-label="ทีมดูแลเคสนี้"
          style={{ top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.ready ? pos.maxHeight : undefined, visibility: pos.ready ? undefined : 'hidden' }}
          onClick={(e) => e.stopPropagation()}
        >
          <p className="team-pop-title">ทีมดูแล · {people.length} คน</p>
          <ul className="team-pop-list">
            {people.map((p) => (
              <li key={p.key} className="team-pop-item">
                <span className={`team-dot tone-${toneOf(p.employee_id ?? p.key)}`} aria-hidden="true">{initialsOf(p)}</span>
                <span className="team-pop-text">
                  <span className="team-pop-name">
                    {p.first_name} {p.last_name}
                    {p.tag && <span className="team-pop-tag">{p.tag}</span>}
                  </span>
                  <span className="team-pop-sub">
                    {[p.employee_id, POSITION_LABELS[p.position]].filter(Boolean).join(' · ')}
                  </span>
                  {/* เบอร์บรรทัดของตัวเอง — ต่อท้ายตำแหน่งยาว ๆ (นักกายภาพบำบัด) แล้วหักเป็นสามบรรทัด */}
                  {p.phone && (
                    <span className="team-pop-sub"><a className="link mono" href={`tel:${p.phone}`}>{formatPhone(p.phone)}</a></span>
                  )}
                </span>
                {canOpenEmployee && p.employee_id && (
                  <Link className="btn tiny" to={`/employees/${p.employee_id}`}>ดูข้อมูล</Link>
                )}
              </li>
            ))}
          </ul>
        </div>,
        document.body,
      )}
    </>
  );
}
