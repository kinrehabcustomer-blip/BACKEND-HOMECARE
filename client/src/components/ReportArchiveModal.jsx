import { useEffect } from 'react';
import { useSheetSwipe } from '../lib/sheetSwipe.js';
import { useScrollLock } from '../lib/scrollLock.js';
import CaseReports from './CaseReports.jsx';
import { caseCode } from '../lib/patientCode.js';

/**
 * popup "ตารางรายงานทั้งหมด" ของเคสหนึ่งใบ
 *
 * เคสที่ดูแลต่อเนื่องบันทึกวันละ 2–4 ครั้ง คลังจึงโตขึ้นทุกวันจนกางในหน้าเคสไม่ไหว
 * (หน้าเคสมีทั้งข้อมูลผู้รับบริการ ที่อยู่ ตารางกะ — รายงานสองร้อยใบจะดันทุกอย่างตกจอไปหมด)
 * หน้าเคสจึงเหลือแค่ใบล่าสุดไม่กี่ใบ แล้วมาเปิดที่นี่เมื่อต้องไล่ย้อนหลังจริงๆ
 *
 * ข้างในเป็น CaseReports ตัวเดิมที่ไม่ได้จำกัดจำนวน — ตัวกรองเดือน/ประเภท การแบ่งหน้า
 * และการกางดูรายใบ จึงเป็นชุดเดียวกับที่อื่นทั้งหมด ไม่ต้องเรียนรู้หน้าจอใหม่
 */
export default function ReportArchiveModal({ caseId, caseInfo, title, heading = 'รายงานอาการผู้รับบริการ', scope, currentEmployeeId, readOnly, patientWide = false, backfillVisits = null, startAdding = false, startVisitId = null, onClose }) {
  const sheetRef = useSheetSwipe(onClose); // จอแคบ: ปัดลงเพื่อปิด
  useScrollLock();
  useEffect(() => {
    const onKeyDown = (e) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    /* stopPropagation: popup นี้อาจถูกวางเป็นลูกของฉากหลังของหน้าแม่ — คลิกฉากหลังต้องปิดแค่ชั้นนี้ ไม่ใช่หน้าแม่ไปด้วย */
    <div className="modal-backdrop modal-stacked" onClick={(e) => { e.stopPropagation(); onClose(); }}>
      <div className="modal modal-wide is-subsheet report-archive" ref={sheetRef} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          {/* ดีไซน์ v2: หัวข้อก่อน แล้ว "ชื่อผู้รับบริการ · รหัสเคส" บรรทัดเดียว (ข้อมูลเดิม สลับลำดับ) */}
          <div>
            <h2>{heading}</h2>
            <p className="muted">{title && <>{title}<span aria-hidden="true"> · </span></>}<span className="mono ra-code">{caseCode(caseId)}</span></p>
          </div>
          <button className="modal-close" onClick={onClose} aria-label="ปิด">×</button>
        </header>

        <div className="modal-body">
          <CaseReports
            caseId={caseId}
            caseInfo={caseInfo}
            scope={scope}
            currentEmployeeId={currentEmployeeId}
            readOnly={readOnly}
            patientWide={patientWide}
            backfillVisits={backfillVisits}
            startAdding={startAdding}
            startVisitId={startVisitId}
            allowAdd={false}
          />
        </div>

        <footer className="modal-foot">
          <button className="btn primary" onClick={onClose}>ปิด</button>
        </footer>
      </div>
    </div>
  );
}
