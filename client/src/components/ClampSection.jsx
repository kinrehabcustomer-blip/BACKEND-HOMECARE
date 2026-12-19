import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useScrollLock } from '../lib/scrollLock.js';

/**
 * การ์ดขนาดคงที่ในป๊อปอัปเคส (ผู้ใช้ขอ 19 ธ.ค. 2569
 * "ทุกการ์ดในรายละเอียดเคส ให้คงขนาดการ์ดเท่าเดิมตลอด หากมีข้อมูลที่มากกว่าขนาดการ์ดให้ย่อข้อมูลแล้วเปิดดูข้อมูลเต็มเป็น popup ได้")
 *
 * ความสูงการ์ดคุมด้วย CSS (popups-case.css · .clamp-card) — ที่นี่แค่วัดว่าเนื้อหาล้นไหม
 * ล้น = จางท้ายการ์ด + ปุ่ม "ดูทั้งหมด" → ป๊อปอัปซ้อนที่วาดเนื้อหาเดียวกันเต็มความยาว
 * (children ชุดเดิม · state อยู่ที่ CaseModal ปุ่มในป๊อปอัปจึงทำงานเหมือนในการ์ด)
 *
 * title = หัวป๊อปอัป · ในป๊อปอัปซ่อน h3 ของการ์ดเอง (ซ้ำกับหัว) แต่ปุ่มในหัวการ์ดยังอยู่
 */
export default function ClampSection({ title, className = '', children }) {
  const ref = useRef(null);
  const [over, setOver] = useState(false);
  const [open, setOpen] = useState(false);

  /* เนื้อหาเปลี่ยนได้ทุกครั้งที่ render (โหลดนัด/ใบแจ้งหนี้ทีหลัง · กางฟอร์ม) — วัดใหม่ทุกรอบ
     + ResizeObserver ที่ลูกแต่ละตัว (รูป/ฟอนต์โหลดเสร็จ · จอเปลี่ยนความกว้าง แต่การ์ดสูงเท่าเดิม) */
  /* วัดจากขอบล่างของลูกเทียบกับขอบล่างพื้นที่เนื้อหาของการ์ด — การ์ดใช้ overflow: clip
     (กด Tab ไปโดนของที่ถูกตัดแล้วการ์ดไม่เลื่อนเนื้อหาเพี้ยน) ซึ่งไม่ใช่กล่องเลื่อน จึงพึ่ง scrollHeight ไม่ได้ */
  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const limit = box.bottom - parseFloat(cs.paddingBottom) - parseFloat(cs.borderBottomWidth);
    let bottom = box.top;
    for (const child of el.children) {
      if (child.classList.contains('clamp-more')) continue;
      bottom = Math.max(bottom, child.getBoundingClientRect().bottom);
    }
    setOver(bottom > limit + 1);
  };
  useLayoutEffect(measure);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const child of el.children) ro.observe(child);
    return () => ro.disconnect();
  });

  return (
    <>
      <section ref={ref} className={`clamp-card${over ? ' is-over' : ''}${className ? ` ${className}` : ''}`}>
        {children}
        {over && (
          <div className="clamp-more">
            <button type="button" className="btn tiny" onClick={() => setOpen(true)}>
              ดูทั้งหมด
            </button>
          </div>
        )}
      </section>
      {open && <ClampPopup title={title} className={className} onClose={() => setOpen(false)}>{children}</ClampPopup>}
    </>
  );
}

function ClampPopup({ title, className, onClose, children }) {
  useScrollLock();
  const closeRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // ครั้งเดียวตอนเปิด — onClose เป็นฟังก์ชันใหม่ทุก render ของ CaseModal ถ้าผูกไว้ โฟกัสจะเด้งกลับปุ่มปิดทุกครั้ง
  useEffect(() => {
    const opener = document.activeElement;
    closeRef.current?.focus();
    // Esc ปิดเฉพาะป๊อปอัปนี้ ไม่ให้ป๊อปอัปเคสข้างหลังปิดตาม (CaseModal ฟังแบบ bubble — ดักช่วง capture ก่อน)
    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onCloseRef.current();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      opener?.focus?.({ preventScroll: true }); // กลับไปที่ปุ่ม "ดูทั้งหมด" ที่กดเปิด
    };
  }, []);

  return createPortal(
    <div className="modal-backdrop modal-stacked" onClick={onClose}>
      <div
        className="modal detail-modal case-modal clamp-pop"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <div><h2>{title}</h2></div>
          <button ref={closeRef} type="button" className="modal-close" onClick={onClose} aria-label="ปิด">×</button>
        </header>
        <div className="modal-body">
          <section className={className || undefined}>{children}</section>
        </div>
      </div>
    </div>,
    document.body,
  );
}
