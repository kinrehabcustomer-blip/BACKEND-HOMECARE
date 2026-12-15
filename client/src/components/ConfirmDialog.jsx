import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useScrollLock } from '../lib/scrollLock.js';

/**
 * กล่องยืนยันของระบบ — แทน window.confirm() ที่เด้งเป็นกล่อง "localhost:5173 บอกว่า" ของเบราว์เซอร์
 * (ผู้ใช้ขอ 9 พ.ย. 2569 "ทำเป็น ui")
 *
 *   const ask = useConfirm();
 *   if (!(await ask({ title: 'ปิดเคส?', items: ['…'], confirmLabel: 'ปิดเคส', danger: true }))) return;
 *
 * เหตุผลเดียวกับ ConfirmButton: confirm() ถูกบล็อกได้แล้วคืน false เงียบๆ (ปุ่มกดไม่ติดโดยไม่มีอะไรบอก)
 * และเป็นตัวหนังสือล้วน จัดหัวข้อ/รายการไม่ได้ · ตัวนี้เรียกจากโค้ดได้ (คืน Promise<boolean>)
 * เหมาะกับจุดที่ต้องถามกลางทาง เช่น server ตีกลับมาว่า "ข้อมูลยังไม่ครบ จะทำต่อไหม"
 *
 * ปุ่มปลอดภัย (ยกเลิก) รับโฟกัสก่อน · Esc / แตะฉากหลัง = ยกเลิก · วาดที่ document.body (ดู ConfirmButton)
 */
const ConfirmContext = createContext(null);

export function ConfirmProvider({ children }) {
  const [req, setReq] = useState(null); // { title, detail, items, confirmLabel, cancelLabel, danger, input, select, resolve }
  const [text, setText] = useState('');
  const [choice, setChoice] = useState('');
  const [checked, setChecked] = useState(true);
  const cancelRef = useRef(null);
  const inputRef = useRef(null);

  const ask = useCallback(
    (opts) =>
      new Promise((resolve) => {
        const o = typeof opts === 'string' ? { title: opts } : opts;
        setText(o.input?.initial ?? '');
        setChoice(o.select?.initial ?? '');
        setChecked(o.check?.initial ?? true);
        setReq({ ...o, resolve });
      }),
    [],
  );

  /* input = มีช่องกรอกข้อความ → ตอบตกลงได้ข้อความ (string) · ยกเลิกได้ null แทน false
     select = มีช่องเลือก (16 พ.ย. 2569 · เช่น หมวดเหตุผลยกเลิกนัด) → ตอบตกลงได้ { choice, text } · ยกเลิกได้ null
     check = มีช่องติ๊ก (15 ธ.ค. 2569 · เช่น "แจ้งญาติทาง LINE") → ตอบตกลงได้ { choice, text, checked } · ยกเลิกได้ null
     ผู้เรียกแบบเดิม (ไม่มี input/select/check) ยังได้ true/false เหมือนเดิม */
  const answer = useCallback((value) => {
    setReq((cur) => {
      if (cur?.select || cur?.check) cur.resolve(value ? value : null);
      else cur?.resolve(cur?.input ? (value ? value : null) : value);
      return null;
    });
  }, []);
  const needText = Boolean(req?.input?.required) && text.trim() === '';
  const needChoice = Boolean(req?.select?.required) && !choice;

  useScrollLock(Boolean(req));

  useEffect(() => {
    if (!req) return undefined;
    // ช่องเลือกรับโฟกัสเองผ่าน autoFocus ของตัวที่ select.render วาด
    if (!req.select) (req.input ? inputRef : cancelRef).current?.focus();
    // Esc ปิดเฉพาะกล่องนี้ ไม่ให้ popup แม่ข้างหลังปิดตามไปด้วย (ดักช่วง capture แล้วหยุด)
    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      answer(false);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [req, answer]);

  return (
    <ConfirmContext.Provider value={ask}>
      {children}
      {req &&
        createPortal(
          <div className="modal-backdrop modal-stacked" onClick={() => answer(false)}>
            <div
              className="modal modal-narrow confirm-box"
              role="alertdialog"
              aria-modal="true"
              aria-label={req.title}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-body confirm-body">
                <h2>{req.title}</h2>
                {req.detail && <p className="muted">{req.detail}</p>}
                {req.items?.length > 0 && (
                  <ul className={`confirm-items${req.itemsTone === 'warn' ? ' is-warn' : ''}`}>
                    {req.items.map((t) => <li key={t}>{t}</li>)}
                  </ul>
                )}
                {/* select.render(ค่า, ตั้งค่า) — ผู้เรียกวาดช่องเลือกเอง (เช่น ReasonPicker) กล่องนี้แค่ถือค่าไว้ */}
                {req.select && <div className="confirm-input">{req.select.render(choice, setChoice)}</div>}
                {req.input && (
                  <label className="confirm-input">
                    <span className="field-label">{req.input.label}</span>
                    <textarea
                      ref={inputRef}
                      rows={3}
                      maxLength={req.input.maxLength ?? 300}
                      placeholder={req.input.placeholder}
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                    />
                  </label>
                )}
                {/* check = ตัวเลือกเปิด/ปิด 1 ข้อ — hint เปลี่ยนตามค่าที่ติ๊ก (บอกผลของการเลือกนั้น) */}
                {req.check && (
                  <label className={`confirm-check${checked ? ' is-on' : ''}`}>
                    <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
                    <span className="confirm-check-text">
                      <strong>{req.check.label}</strong>
                      {req.check.hint && <small>{typeof req.check.hint === 'function' ? req.check.hint(checked) : req.check.hint}</small>}
                    </span>
                  </label>
                )}
                {req.note && <p className="muted confirm-note">{req.note}</p>}
              </div>
              <footer className="modal-foot">
                {/* notice: true = กล่องแจ้งเตือนปุ่มเดียว (รับทราบ) ไม่มีอะไรให้เลือก เช่น เตือนหลังทำรายการเสร็จแล้ว */}
                {!req.notice && (
                  <button type="button" className="btn" ref={cancelRef} onClick={() => answer(false)}>
                    {req.cancelLabel ?? 'ยกเลิก'}
                  </button>
                )}
                <button
                  type="button"
                  className={`btn ${req.danger ? 'danger' : 'primary'}`}
                  ref={req.notice ? cancelRef : undefined}
                  disabled={needText || needChoice}
                  onClick={() =>
                    answer(req.select || req.check ? { choice, text: text.trim(), checked } : req.input ? text.trim() : true)}
                >
                  {(typeof req.confirmLabel === 'function' ? req.confirmLabel(checked) : req.confirmLabel) ?? (req.notice ? 'รับทราบ' : 'ยืนยัน')}
                </button>
              </footer>
            </div>
          </div>,
          document.body,
        )}
    </ConfirmContext.Provider>
  );
}

/** คืนฟังก์ชัน ask(opts) → Promise<boolean> · opts เป็นข้อความเฉยๆ ก็ได้ (ใช้เป็นหัวข้อ)
 *  opts.input = { label, placeholder, required, maxLength } → Promise<string | null> (ข้อความที่กรอก / ยกเลิก)
 *  opts.select = { render(value, setValue), required, initial } → Promise<{ choice, text } | null>
 *  opts.check = { label, hint (ข้อความ หรือ (checked) => ข้อความ), initial = true } → Promise<{ choice, text, checked } | null>
 *  opts.confirmLabel เป็นฟังก์ชัน (checked) => ชื่อปุ่ม ได้ เมื่อมี check */
export function useConfirm() {
  const ask = useContext(ConfirmContext);
  // ไม่มี Provider (เช่นในเทสต์) — ถอยไปใช้กล่องของเบราว์เซอร์ ดีกว่าโยน error ทั้งหน้า
  return ask ?? ((o) => Promise.resolve(o?.input ? window.prompt(o.title, '') : window.confirm(typeof o === 'string' ? o : [o.title, o.detail, ...(o.items ?? [])].filter(Boolean).join('\n'))));
}

/** ออกจากฟอร์มที่ยังไม่บันทึก — ข้อความชุดเดียวกันทุกฟอร์ม · ปุ่มปลอดภัยคือ "อยู่ต่อ" */
export const LEAVE_UNSAVED = {
  title: 'ยังไม่ได้บันทึก — ออกจากหน้านี้เลยไหม?',
  detail: 'ข้อมูลที่กรอกหรือแก้ไว้จะหาย',
  cancelLabel: 'อยู่ต่อ',
  confirmLabel: 'ออกโดยไม่บันทึก',
  danger: true,
};
