import { useEffect, useRef } from 'react';
import { useSheetSwipe } from '../lib/sheetSwipe.js';
import { useScrollLock } from '../lib/scrollLock.js';
import FamilyAccess from './FamilyAccess.jsx';
import { caseCode } from '../lib/patientCode.js';

/**
 * "ญาติที่ดูผ่าน LINE" แบบ popup — เปิดจากปุ่มบนแถบล่างของหน้าเคส ข้างปุ่มยกเลิกเคส
 * (ผู้ใช้ขอ 19 ธ.ค. 2569 — เดิมเป็นการ์ดเต็มความกว้างกลางหน้าเคส) · เนื้อในคือ FamilyAccess ตัวเดิมทั้งหมด
 *
 * Esc: ไทม์ไลน์ญาติ (ซ้อนอีกชั้น) ดัก Esc ในช่วง capture แล้วหยุดไว้เอง · กล่องยืนยันเปิดอยู่ = ให้มันปิดก่อน
 */
export default function FamilyAccessModal({ caseItem, disabled, onClose }) {
  const sheetRef = useSheetSwipe(onClose); // จอแคบ: ปัดลงเพื่อปิด
  useScrollLock();
  const closeRef = useRef(null);

  useEffect(() => {
    const previous = document.activeElement;
    closeRef.current?.focus();
    const onKeyDown = (e) => {
      if (e.key !== 'Escape' || document.querySelector('.confirm-box')) return;
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previous?.focus?.();
    };
  }, [onClose]);

  return (
    <div className="modal-backdrop modal-stacked" onClick={onClose}>
      <div
        className="modal modal-narrow is-subsheet family-access-modal"
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label="ญาติที่ดูผ่าน LINE"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <div>
            <h2>ญาติที่ดูผ่าน LINE</h2>
            <p className="muted">
              {caseItem.client_name}
              <span aria-hidden="true"> · </span>
              <span className="mono">{caseCode(caseItem.case_id)}</span>
            </p>
          </div>
          <button className="modal-close" ref={closeRef} onClick={onClose} aria-label="ปิด">×</button>
        </header>

        <div className="modal-body">
          <FamilyAccess caseId={caseItem.case_id} disabled={disabled} />
        </div>

        <footer className="modal-foot">
          <button className="btn primary" onClick={onClose}>เสร็จสิ้น</button>
        </footer>
      </div>
    </div>
  );
}
