import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useCanSeeStaffPay } from '../auth.jsx';
import { useToast } from '../toast.jsx';
import { useConfirm } from './ConfirmDialog.jsx';
import ReasonPicker, { useHasReasons } from './ReasonPicker.jsx';
import { useSheetSwipe } from '../lib/sheetSwipe.js';
import { useScrollLock } from '../lib/scrollLock.js';
import CaseVisitsModal from './CaseVisitsModal.jsx';
import PackSummary from './PackSummary.jsx';
import SchedulePeek from './SchedulePeek.jsx';
import CaseReports from './CaseReports.jsx';
import FamilyAccessModal from './FamilyAccessModal.jsx';
import CaseLocationLink from './CaseLocationLink.jsx';
import CaseReportDoc from './CaseReportDoc.jsx';
import ReportArchiveModal from './ReportArchiveModal.jsx';
import InvoiceModal from './InvoiceModal.jsx';
import CaseChargeModal from './CaseChargeModal.jsx';
import { POSITION_LABELS, GENDER_LABELS, SERVICE_KIND_LABELS, INVOICE_STATUS_LABELS, CASE_EVENT_LABELS, formatBaht, formatDate, stampText, positionsForCase, coverPositionsForCase, coverText, todayTH, caseStage, serviceKindOf, bundledPhysioText, packQtyText, physioSessionsText } from '../labels.js';
import LineIcon from './LineIcon.jsx';

/* รายงานอาการในหน้าเคส: กางล่าสุดได้ 5 ใบ · เกินนั้นพับรายการเก็บได้ (จำการพับ/กางไว้ในเครื่อง) */
const REPORT_FOLD_AT = 5;
const REPORT_FOLD_KEY = 'case.reportsFolded';
/* ส่วนย่อยของหน้าต่างเคส (รายงาน · ญาติ · LINE ลูกค้า) โผล่หลังข้อมูลเคสมาถึง แล้วจึงเริ่มดึงของตัวเอง = ต้องรอสองรอบ
   หน้าต่างยิงเส้นเดียวกันล่วงหน้าตั้งแต่เปิด แล้วให้ส่วนย่อยหยิบคำตอบไปใช้ภายในช่วงนี้ (api.js · keep) — ตรวจความเร็ว 24 พ.ย. 2569
   ส่วนย่อยไม่ต้องแก้: ยิงเส้นเดิมตามปกติ ได้คำตอบที่มาถึงแล้วทันที · บันทึกอะไรก็ตาม = ล้างทิ้ง ดึงใหม่ตามเดิม */
const PREFETCH = { keep: 10_000 };
import ClampSection from './ClampSection.jsx';
import StaffPicker from './StaffPicker.jsx';
import { AddonLines, CaseStatus } from './CaseAddons.jsx';
import { formatPhone, formatPhoneInput } from '../lib/phone.js';
import { caseCode } from '../lib/patientCode.js';
import { isProcedure, addonLabel } from '../lib/addons.js';
import DateInput from './DateInput.jsx';

/**
 * ชื่อบริการของเคส — สองสายเก็บคนละที่ (Homecare = รูปแบบ+เกรด, กายภาพ = ชื่อแพ็คเกจ)
 * ไม่อ่าน service_kind ตรงๆ เพราะเคสเก่าที่เปิดก่อนมีสองสายยังเป็น null อยู่ — ดูจากของที่ผูกไว้จริงแทน
 */
const serviceName = (c) => {
  if (c.physio_package_id && c.physio_package_name) {
    return [c.physio_package_name, packQtyText(c), physioSessionsText(c)].filter(Boolean).join(' · ');
  }
  return [c.format_name, c.grade_name, packQtyText(c)].filter(Boolean).join(' · ') || null;
};

/** รวมสองค่าที่คู่กันเป็นบรรทัดเดียว — กรอกมาแค่ค่าเดียวก็ยังแสดงค่านั้นได้ ไม่ต้องรอครบคู่ */
const genderAge = (c) =>
  [GENDER_LABELS[c.patient_gender], c.patient_age != null && `${c.patient_age} ปี`]
    .filter(Boolean)
    .join(' / ');

const weightHeight = (c) =>
  [c.weight_kg != null && `${c.weight_kg} กก.`, c.height_cm != null && `${c.height_cm} ซม.`]
    .filter(Boolean)
    .join(' / ');

const FOCUSABLE = 'a[href], button:not(:disabled), input, select, textarea, [tabindex]:not([tabindex="-1"])';

function Field({ label, value, mono, wide = false }) {
  const empty = value == null || value === '' || value === false;
  return (
    <div className={`field${wide ? ' is-wide' : ''}`}>
      <span className="field-label">{label}</span>
      <span className={`field-value ${mono ? 'mono' : ''} ${empty ? 'is-empty' : ''}`}>
        {empty ? 'ไม่ได้ระบุ' : value}
      </span>
    </div>
  );
}

/** บริการของเคสในบรรทัดเดียว: สาย · รูปแบบ/แพ็ก · เกรด · ระดับ · จำนวนแพ็ก (· จำนวนครั้ง/อายุของแพ็กกายภาพ) */
const serviceLine = (c) => {
  const detail = c.physio_package_id
    ? [c.physio_package_name, packQtyText(c), physioSessionsText(c),
      c.physio_duration_months && `${c.physio_duration_months} เดือน`]
    : [c.format_name, c.grade_name, c.pkg_staff_tier, packQtyText(c)];
  return [SERVICE_KIND_LABELS[c.service_kind], ...detail].filter(Boolean).join(' · ') || null;
};

const money2 = (n) => Math.round(Number(n) * 100) / 100;

/**
 * ค่าใช้จ่ายของเคสในกล่องเดียว (จัดใหม่ 17 พ.ย. 2569 · ผู้ใช้: "จัดระเบียบ layout ตรงนี้ใหม่")
 * เดิมกระจายอยู่สามที่: ช่อง "ค่าบริการที่ได้รับ" เป็นประโยคยาว (รวม — Homecare + กายภาพ) · อุปกรณ์เสริม · หัตถการ
 * แต่ละอย่างมีกล่องของตัวเอง จนต้องบวกเลขเองว่าเคสนี้เก็บเท่าไร
 * ตอนนี้บรรทัดละรายการ: ค่าบริการ → แพ็กกายภาพที่รวมใบ → อุปกรณ์เสริม → หัตถการ (VN บรรทัดเล็กใต้ชื่อ) → รวม
 * ค่าจ้างพนักงานอยู่นอกกล่อง — เป็นต้นทุน ไม่ใช่เงินที่เก็บจากลูกค้า (เห็นเฉพาะผู้จัดการ)
 * "รวม" = ค่าใช้จ่ายทั้งหมดของเคส (อุปกรณ์ที่เพิ่มหลังออกใบไปอยู่ใบค่าใช้จ่ายเพิ่มเติม จึงไม่ใช่ยอดของใบใบเดียวเสมอไป)
 */
function CostBreakdown({ item, seePay }) {
  const kind = SERVICE_KIND_LABELS[item.service_kind];
  const rows = [
    {
      key: 'fee',
      tag: 'ค่าบริการ',
      name: [kind, packQtyText(item)].filter(Boolean).join(' '),
      amount: item.fee == null ? null : Number(item.fee),
    },
    ...(item.bundled_physio ?? []).map((b) => ({
      key: `physio-${b.case_id}`,
      tag: 'แพ็กกายภาพ',
      name: [b.name ?? 'แพ็คเกจกายภาพบำบัด', b.sessions && `${b.sessions} ครั้ง`].filter(Boolean).join(' · '),
      amount: b.fee == null ? null : Number(b.fee),
    })),
    ...(item.addons ?? []).filter((x) => !isProcedure(x)).map((x, i) => ({
      key: `eq-${i}`,
      tag: 'อุปกรณ์เสริม',
      name: `${x.name}${x.quantity != null && Number(x.quantity) !== 1 ? ` ×${x.quantity}` : ''}`,
      amount: money2((x.quantity ?? 1) * (x.unit_price ?? 0)),
    })),
    ...(item.addons ?? []).filter(isProcedure).map((x, i) => ({
      key: `pr-${x.vn ?? i}`,
      tag: 'หัตถการ',
      name: x.name,
      sub: x.vn,
      amount: money2((x.quantity ?? 1) * (x.unit_price ?? 0)),
    })),
  ];
  const total = money2(rows.reduce((sum, r) => sum + (r.amount ?? 0), 0));
  const hasAny = rows.some((r) => r.amount != null);
  /* เคสกลางทาง: ลูกค้าจ่ายไปแล้วก่อนเข้าระบบ — หักให้เห็นยอดที่ยังต้องเก็บจริง (ใบแจ้งหนี้คิดแบบเดียวกัน) */
  const prepaid = item.joined_midway ? money2(item.carried_paid ?? 0) : 0;
  const due = money2(Math.max(0, total - prepaid));
  /* พับไว้เป็นค่าเริ่มต้น — เห็นแค่ยอดรวม กดแถบเพื่อกางรายการ (ผู้ใช้ขอ 17 พ.ย. 2569)
     ใช้ <details> ของเบราว์เซอร์: กด/Enter/Space เปิดปิดได้ และโปรแกรมอ่านจอบอกสถานะเอง ไม่ต้องจำ state */
  return (
    <details className="cost-box">
      <summary className="cost-summary">
        <span className="field-label">ค่าใช้จ่าย</span>
        <span className="cost-summary-total">
          {!hasAny ? <span className="muted">ไม่ได้ระบุ</span>
            : prepaid > 0 ? <>ต้องเก็บอีก <strong>{formatBaht(due)}</strong></>
              : <>รวม <strong>{formatBaht(total)}</strong></>}
        </span>
        <span className="cost-summary-more">
          <span className="cost-when-closed">ดูรายละเอียด</span>
          <span className="cost-when-open">ซ่อน</span>
          <LineIcon name="chevron" className="cost-chev" />
        </span>
      </summary>
      <ul className="cost-rows">
        {rows.map((r) => (
          <li className="cost-row" key={r.key}>
            <span className="cost-name">
              <span><span className="cost-tag">{r.tag}</span>{r.name}</span>
              {r.sub && <span className="cost-sub mono">{r.sub}</span>}
            </span>
            <span className={`cost-amt${r.amount == null ? ' is-empty' : ''}`}>
              {r.amount == null ? 'ไม่ได้ระบุ' : formatBaht(r.amount)}
            </span>
          </li>
        ))}
        {(rows.length > 1 || prepaid > 0) && (
          <li className="cost-row is-total">
            <span className="cost-name">รวม</span>
            <span className="cost-amt">{formatBaht(total)}</span>
          </li>
        )}
        {prepaid > 0 && (
          <>
            <li className="cost-row is-prepaid">
              <span className="cost-name">ชำระแล้วก่อนเข้าระบบ</span>
              <span className="cost-amt">−{formatBaht(prepaid)}</span>
            </li>
            <li className="cost-row is-total">
              <span className="cost-name">ต้องเก็บอีก</span>
              <span className="cost-amt">{formatBaht(due)}</span>
            </li>
          </>
        )}
      </ul>
      {/* ยอดที่พนักงานจะเห็นเป็นรายได้ของตัวเองเมื่อปิดเคส (เฉพาะผู้จัดการ) — อยู่ในส่วนที่พับด้วย ไม่โชว์ต้นทุนค้างบนจอ */}
      {seePay && (
        <p className="cost-pay">
          <span>ค่าจ้างพนักงาน</span>
          <span className={`cost-amt${item.staff_pay == null ? ' is-empty' : ''}`}>
            {item.staff_pay == null ? 'ไม่ได้ระบุ' : formatBaht(item.staff_pay)}
          </span>
        </p>
      )}
      {seePay && Number(item.carried_staff_paid ?? 0) > 0 && (
        <p className="cost-pay">
          <span>จ่ายพนักงานไปแล้วก่อนเข้าระบบ</span>
          <span className="cost-amt">{formatBaht(item.carried_staff_paid)}</span>
        </p>
      )}
    </details>
  );
}

/**
 * แก้ช่องที่เปลี่ยนบ่อยที่สุดได้ตรงนี้เลย ไม่ต้องออกไปหน้าฟอร์มเต็ม (ที่ยาว 800 บรรทัด)
 * สถานะไม่อยู่ในนี้เพราะเปลี่ยนผ่านปุ่ม action เฉพาะทาง (เริ่ม/ปิด/ยกเลิก) ที่คุมลำดับสถานะไว้แล้ว
 */
function QuickEdit({ item, onDone, onCancel }) {
  const toast = useToast();
  const [form, setForm] = useState({
    start_date: item.start_date ?? '',
    end_date: item.end_date ?? '',
    fee: item.fee ?? '',
    client_phone: item.client_phone ?? '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const field = (key) => ({
    value: key.endsWith('phone') ? formatPhoneInput(form[key]) : form[key],
    onChange: (e) => setForm((prev) => ({ ...prev, [key]: key.endsWith('phone') ? formatPhoneInput(e.target.value) : e.target.value })),
  });

  async function handleSubmit(e) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      // ช่องว่างต้องเป็น null ไม่ใช่ "" ไม่งั้นไม่ผ่าน validation ของวันที่/เบอร์โทร
      const blank = (v) => (String(v).trim() === '' ? null : String(v).trim());
      await api.updateCase(item.case_id, {
        start_date: blank(form.start_date),
        end_date: blank(form.end_date),
        fee: form.fee === '' ? null : Number(form.fee),
        client_phone: blank(form.client_phone),
      });
      toast('บันทึกแล้ว');
      onDone();
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }

  return (
    <form className="quick-edit" onSubmit={handleSubmit}>
      {error && <p className="error">{error}</p>}
      <div className="grid cols-2">
        <label>วันเริ่ม<DateInput {...field('start_date')} /></label>
        <label>วันสิ้นสุด<DateInput {...field('end_date')} /></label>
        <label>ค่าบริการ (บาท)<input type="number" min="0" step="0.01" {...field('fee')} /></label>
        <label>เบอร์ติดต่อคุณญาติ<input inputMode="tel" {...field('client_phone')} /></label>
      </div>
      <div className="quick-edit-actions">
        <button className="btn" type="button" onClick={onCancel} disabled={saving}>ยกเลิก</button>
        <button className="btn primary" type="submit" disabled={saving}>
          {saving ? 'กำลังบันทึก…' : 'บันทึก'}
        </button>
      </div>
    </form>
  );
}

export default function CaseModal({ caseId, sendPartnerId = null, siblings = [], onNavigate, onClose, onChanged }) {
  // ค่าจ้างพนักงานเห็นเฉพาะผู้จัดการ เหมือนหน้าแพ็คเกจและหน้าเปิดเคส
  // (server ตัดฟิลด์ออกจาก payload ให้อยู่แล้ว ตรงนี้แค่ไม่วาดช่องเปล่าค้างไว้)
  const seePay = useCanSeeStaffPay();
  /* ปุ่มย้อนกลับในหัวป๊อปอัป — กดลิงก์ข้ามเคสในป๊อปอัป (เช่น Homecare → แพ็กกายภาพเสริม)
     ลิงก์ฝาก fromCase ไว้ใน history state → ถอยประวัติหนึ่งก้าวก็กลับเคสเดิม (ปุ่ม back ของเบราว์เซอร์ทำแบบเดียวกัน) */
  const location = useLocation();
  const navigate = useNavigate();
  const fromCase = location.state?.fromCase && location.state.fromCase !== caseId ? location.state.fromCase : null;
  /* เดิมมีแต่ QuickEdit ที่เรียก useToast() ทั้งที่ตัว CaseModal เองก็เรียก toast() อยู่
     (ปุ่ม "อนุมัติทั้งหมด") — พังเงียบมาตลอดเพราะอยู่ใน onClick จึงโยนต่อเมื่อมีคนกดจริง */
  const toast = useToast();
  const ask = useConfirm();
  const boxRef = useRef(null);
  // จอแคบ: ปัดลงเพื่อปิด — ใช้ ref เดียวกับ focus trap เพราะ element เดียวแปะสอง ref ไม่ได้
  useSheetSwipe(onClose, boxRef);
  const [editing, setEditing] = useState(false);
  // popup เพิ่มหัตถการ / อุปกรณ์เสริม ('procedure' | 'equipment' | null)
  const [chargeMode, setChargeMode] = useState(null);
  const [item, setItem] = useState(null);
  // รวมหน้าหลังบ้าน ข้อ 3 (ดร. 24 ต.ค. 2569) — ปุ่มกลับไปห้องแชทลูกค้าในแดชบอร์ด admin (ลูกค้าที่ส่งมาจากแชท LINE Kin HomeCare)
  const [chatUrl, setChatUrl] = useState(null);
  useEffect(() => {
    setChatUrl(null);
    if (!caseId) return;
    let cancelled = false; // สลับเคสเร็ว ๆ — คำตอบของเคสก่อนหน้าห้ามมาทับ
    // PREFETCH: ช่อง "LINE ลูกค้า" ในส่วนญาติ (FamilyAccess) ดึงเส้นเดียวกัน — ใช้คำตอบนี้ ไม่ยิงซ้ำ
    api.caseCustomerLine(caseId, PREFETCH).then((d) => { if (!cancelled) setChatUrl(d?.chat_url || null); }).catch(() => {});
    return () => { cancelled = true; };
  }, [caseId]);
  const [staff, setStaff] = useState([]);
  const [pick, setPick] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [visits, setVisits] = useState([]);      // ใช้แค่สรุปจำนวนบนปุ่ม การจัดการจริงอยู่ใน popup ย่อย
  const [visitsOpen, setVisitsOpen] = useState(false);
  const [familyOpen, setFamilyOpen] = useState(false); // popup ญาติที่ดูผ่าน LINE (ปุ่มบนแถบล่าง)
  /* มาจากหน้าเปิดเคสที่เลือก "ส่งให้พาร์ทเนอร์" (26 พ.ย. 2569) — เปิดตารางลงนัดให้ครั้งเดียวพร้อมเลือกบริษัทไว้ */
  const autoVisits = useRef(null);
  const [visitPartnerId, setVisitPartnerId] = useState(null);
  /* รายงานอาการผู้รับบริการ — ตัวรายการกางอยู่ในหน้าแล้ว (ดูส่วน "รายงานอาการผู้รับบริการ" ข้างล่าง)
     ตัวนี้เหลือไว้เป็นจำนวนรวม ใช้ตัดสินว่าจะโชว์ปุ่มพิมพ์ไหม — ขอมาหน้าละใบเดียว ไม่ดึงทั้งคลัง */
  const [reports, setReports] = useState({ total: 0 });
  /* รายงานเกิน REPORT_FOLD_AT ใบ = พับรายการเก็บได้ (ผู้ใช้ขอ 17 พ.ย. 2569) — จำการเลือกไว้ในเครื่อง ค่าเริ่มต้น = พับ
     หัวข้อ/ปุ่มยังอยู่ครบตอนพับ · เคสที่มีไม่เกิน 5 ใบกางเสมอ ไม่มีอะไรให้พับ */
  const [reportsFolded, setReportsFolded] = useState(() => {
    try { return localStorage.getItem(REPORT_FOLD_KEY) !== '0'; } catch { return true; }
  });
  const foldReports = (folded) => {
    setReportsFolded(folded);
    try { localStorage.setItem(REPORT_FOLD_KEY, folded ? '1' : '0'); } catch { /* โหมดส่วนตัว — จำไม่ได้ก็ไม่เป็นไร */ }
  };
  const reportsFoldable = reports.total > REPORT_FOLD_AT;
  const reportsHidden = reportsFoldable && reportsFolded;
  const [team, setTeam] = useState([]); // คนที่ร่วมดูแลเคส นอกเหนือจากผู้รับผิดชอบหลัก
  /* ฟอร์มแก้รายงานกางอยู่ในหน้า — Esc/Tab ต้องไม่ปิดทั้งกล่องจนที่พิมพ์ไว้หาย */
  const [reportFormOpen, setReportFormOpen] = useState(false);
  const [reportAddOpen, setReportAddOpen] = useState(false); // popup ลงรายงานย้อนหลัง (ปุ่มอยู่ที่หัวข้อรายงาน)
  /* ใบที่กำลังจะพิมพ์ — โหลดรายงานทั้งคลังตอนกดเท่านั้น (หน้าปกติใช้แค่ไม่กี่ใบล่าสุด)
     ค้างไว้หลังพิมพ์เสร็จก็ไม่มีผล เพราะตัวใบถูกซ่อนบนจออยู่แล้ว */
  const [printReports, setPrintReports] = useState(null);
  const [printing, setPrinting] = useState(false);
  /* ตารางรายงานทั้งหมดใน popup — หน้าเคสกางแค่ใบล่าสุด แต่ต้องมีทางไล่ย้อนหลังทั้งคลัง
     "ในระบบ" เสมอ ไม่ใช่ต้องพิมพ์เป็น PDF ออกไปก่อนถึงจะอ่านครบ */
  const [reportsOpen, setReportsOpen] = useState(false);
  // ฟอร์มยืนยันการยกเลิกเคส — ทำเป็นฟอร์มในหน้าแทน prompt() ที่เบราว์เซอร์บล็อกได้
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  // หมวดเหตุผลยกเลิก (categories · cancel_case) — มีให้เลือก = ต้องเลือกก่อนยืนยัน
  const [cancelReasonId, setCancelReasonId] = useState('');
  const hasCancelReasons = useHasReasons('cancel_case');
  const [invoices, setInvoices] = useState([]);  // ใบแจ้งหนี้ของเคสนี้ (ปกติมีใบเดียว)
  const [openInvoiceId, setOpenInvoiceId] = useState(null);
  const [extras, setExtras] = useState(null);    // ค่าใช้จ่ายเพิ่มเติมที่ยังไม่ได้ออกใบ { items, total }
  const [events, setEvents] = useState([]);      // ประวัติการทำรายการ (audit log) — ใหม่สุดอยู่บน
  const [eventsOpen, setEventsOpen] = useState(false);
  /* แพ็กกายภาพเสริมที่ซื้อเพิ่มในเคส Homecare นี้ — แต่ละแพ็กเป็นเคสกายภาพแยก (cases.addon_of)
     โหลดแยกจากชุดหลัก: โหลดไม่สำเร็จ = แค่ไม่เห็นรายการ (null) ไม่ทำให้ทั้งป๊อปอัปล้ม */
  const [physioAddons, setPhysioAddons] = useState([]);
  useEffect(() => {
    let cancelled = false;
    setPhysioAddons([]);
    api.physioAddons(caseId)
      .then((rows) => !cancelled && setPhysioAddons(rows))
      .catch(() => !cancelled && setPhysioAddons(null));
    return () => {
      cancelled = true;
    };
  }, [caseId]);

  /* เคสกายภาพที่เปิดแยกไว้ก่อน (ไม่ได้เปิดจาก "+ เพิ่มแพ็กกายภาพ") ไม่มี addon_of — ผูกเข้าเคส Homecare ภายหลังได้ (10 พ.ย. 2569)
     linkable = จากเคส Homecare: เคสกายภาพของคนเดียวกันที่ยังไม่ผูก · linkParents = จากเคสกายภาพ: เคส Homecare ที่ผูกเข้าได้
     โหลดตามสายของเคสที่เปิดอยู่ · โหลดไม่สำเร็จ = แค่ไม่เห็นตัวเลือกนี้ */
  const [linkable, setLinkable] = useState([]);
  const [linkParents, setLinkParents] = useState([]);
  const itemKind = item ? serviceKindOf(item) : null;
  const linkKey = item ? `${itemKind}|${item.addon_of ?? ''}|${item.status}|${item.patient_id ?? ''}` : '';
  const loadLinkOptions = () => {
    if (!item || ['closed', 'cancelled'].includes(item.status) || !item.patient_id) {
      setLinkable([]);
      setLinkParents([]);
      return Promise.resolve();
    }
    return Promise.all([
      itemKind === 'homecare' ? api.linkableAddons(caseId).catch(() => []) : [],
      itemKind === 'physio' && !item.addon_of ? api.addonParents(caseId).catch(() => []) : [],
    ]).then(([a, p]) => {
      setLinkable(a);
      setLinkParents(p);
    });
  };
  useEffect(() => {
    loadLinkOptions();
  }, [caseId, linkKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // ดึงเคส รายชื่อพนักงาน และวันนัดพร้อมกัน — จำนวนเคสที่แต่ละคนถืออยู่เปลี่ยนทุกครั้งที่จับคู่/ยกเลิก
  /* เคสที่กล่องกำลังแสดงอยู่ — ผลโหลดของเคสเดิมที่กลับมาช้า (กดเคสถัดไประหว่างบันทึก) ต้องไม่ทับเคสใหม่ (ตรวจ 13 พ.ย. 2569) */
  const currentIdRef = useRef(caseId);
  currentIdRef.current = caseId;
  const load = () => {
    const id = caseId;
    return Promise.all([
      api.getCase(id),
      api.assignableEmployees(),
      api.listVisits(id),
      api.listInvoices({ case_id: id }),
      api.listCaseEvents(id),
      api.listCaseReports(id, { per_page: 1 }),
      api.listCaseTeam(id),
      api.unbilledExtras(id),
    ]).then(([c, list, v, inv, ev, rp, tm, ex]) => {
      if (currentIdRef.current !== id) return;
      setItem(c);
      setStaff(list);
      setVisits(v);
      setInvoices(inv.data);
      setExtras(ex);
      setEvents(ev);
      setReports({ total: rp.total });
      setTeam(tm);
    });
  };

  /**
   * ปิดกล่อง — ถามก่อนถ้ายังมีฟอร์มกางค้างอยู่
   *
   * ฟอร์มในหน้าเต็ม (เพิ่ม/แก้พนักงาน ลูกค้า เคส) มีตัวเตือนก่อนออกจากหน้ามานานแล้ว
   * แต่ฟอร์มที่กางอยู่ใน popup ไม่มีอะไรกันเลย — เผลอกดพื้นหลังหรือปุ่มกากบาททีเดียว
   * ที่พิมพ์ไว้หายทันทีโดยไม่มีจังหวะให้ยั้ง ซึ่งเป็นการกดที่พลาดง่ายกว่าการปิดทั้งแท็บมาก
   */
  const requestClose = async () => {
    const pending = editing ? 'ข้อมูลเคสที่แก้ค้างไว้' : reportFormOpen ? 'รายงานที่กรอกค้างไว้' : null;
    if (pending && !(await ask({
      title: `ยังไม่ได้บันทึก${pending} — ปิดเลยไหม?`,
      detail: 'ปิดแล้วสิ่งที่กรอกไว้จะหาย',
      cancelLabel: 'อยู่ต่อ',
      confirmLabel: 'ปิดโดยไม่บันทึก',
      danger: true,
    }))) return;
    onClose();
  };

  /* สั่งพิมพ์แบบฟอร์มรายงาน — โหลดทั้งคลังก่อน แล้วค่อยเรียกเครื่องพิมพ์
     (หน้าปกติกางแค่ 3 ใบล่าสุด แต่ใบที่ส่งออกไปต้องครบทุกครั้งที่ไปดูแล)
     per_page 100 คือเพดานของ endpoint — เคสที่ยาวกว่านั้นบอกให้รู้ว่าใบนี้ไม่ครบ ไม่ใช่ตัดเงียบๆ */
  async function printReportForm() {
    setPrinting(true);
    setError(null);
    try {
      const res = await api.listCaseReports(caseId, { per_page: 100 });
      if (res.has_more) toast(`เคสนี้มี ${res.total} ใบ — ใบที่พิมพ์รวม 100 ใบล่าสุด`);
      setPrintReports(res.data);
    } catch (err) {
      setError(err.message);
      setPrinting(false);
    }
  }

  /* เรียกเครื่องพิมพ์หลังใบถูกวาดลงหน้าจริงแล้ว — window.print() หยุดรอทั้งหน้าอยู่แล้ว
     จึงต้องมั่นใจว่า React commit เสร็จก่อน (effect ทำงานหลัง commit ตามนิยาม) */
  useEffect(() => {
    if (!printReports) return;
    window.print();
    setPrinting(false);
  }, [printReports]);

  // เปลี่ยนเคส = ใบที่เตรียมไว้ของเคสก่อนหน้าต้องทิ้ง ไม่งั้นกดพิมพ์เคสใหม่แล้วได้รายงานของเคสเก่า
  useEffect(() => {
    setPrintReports(null);
  }, [caseId]);

  useEffect(() => {
    let cancelled = false;
    setItem(null);
    setError(null);
    setEditing(false); // เปลี่ยนเคสแล้วต้องปิดโหมดแก้ ไม่งั้นค่าที่ค้างอยู่จะไปทับข้อมูลเคสใหม่

    // ยิงล่วงหน้าให้ส่วนญาติ (FamilyAccess · FamilyTimeline) — ดู PREFETCH · ผลไม่ใช้ที่นี่ ล้มก็ปล่อย ส่วนย่อยยิงเองตามเดิม
    api.familyLinks(caseId, PREFETCH).catch(() => {});
    api.familyMessages(caseId, PREFETCH).catch(() => {});
    // โควต้าแพ็กกายภาพ — ตัวดึงจริง (useEffect ของ packQuota) รอข้อมูลเคสก่อน จึงยิงล่วงหน้าไว้ให้หยิบ
    api.physioQuota(caseId, PREFETCH).catch(() => {});

    Promise.all([
      api.getCase(caseId),
      api.assignableEmployees(),
      api.listVisits(caseId),
      api.listInvoices({ case_id: caseId }),
      api.listCaseEvents(caseId),
      /* ใช้แค่ total แต่ขอหน้าแรกแบบเดียวกับรายการรายงาน (CaseReports: page 1 · inlineLimit) เป๊ะ
         รายการรายงานที่โผล่ทีหลังจะได้หยิบคำตอบนี้ไปใช้ ไม่ต้องยิงรอบสอง (เดิมขอ per_page=1 แยกอีกเส้น) */
      api.listCaseReports(caseId, { page: 1, per_page: REPORT_FOLD_AT }, PREFETCH),
      api.listCaseTeam(caseId),
      api.unbilledExtras(caseId),
    ])
      .then(([c, list, v, inv, ev, rp, tm, ex]) => {
        if (cancelled) return;
        setItem(c);
        setStaff(list);
        setVisits(v);
        setInvoices(inv.data);
        setExtras(ex);
        setEvents(ev);
        setReports({ total: rp.total });
      setTeam(tm);
        setPick(c.assigned_to ?? '');
      })
      .catch((err) => !cancelled && setError(err.message));

    return () => {
      cancelled = true;
    };
  }, [caseId]);

  /*
   * คืนโฟกัสกลับไปที่แถวเดิมตอนปิด (ไม่ใช่ดีดกลับไปต้นหน้า)
   * ต้องแยกเป็น effect ที่ทำงานครั้งเดียวตลอดอายุกล่อง — ถ้าไปรวมกับ effect ที่มี deps
   * โฟกัสจะถูกคืนออกไปข้างนอกทุกครั้งที่ deps เปลี่ยน (เช่น ตอนเปิด popup วันนัด)
   */
  useScrollLock();
  useEffect(() => {
    const previous = document.activeElement;
    boxRef.current?.focus();
    return () => previous?.focus?.();
  }, []);

  /* ปิดด้วย Esc + ขังโฟกัสไว้ในกล่อง — ถ้าไม่ขัง Tab จะวิ่งไปโดนลิงก์ที่อยู่หลังฉาก */
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        // popup ย่อยเปิดอยู่ = ให้มันปิดตัวเองก่อน ไม่ใช่ปิดทั้งสองชั้นพร้อมกัน
        if (visitsOpen || reportsOpen || openInvoiceId || familyOpen) return;
        e.stopPropagation();
        // กำลังแก้อยู่ / ยืนยันยกเลิกอยู่ — Esc ควรพับสิ่งนั้นก่อน ไม่ใช่ปิดทั้งกล่องจนที่พิมพ์ไว้หาย
        if (cancelOpen) setCancelOpen(false);
        else if (editing) setEditing(false);
        else if (reportFormOpen) return; // ฟอร์มรายงานมีปุ่ม "ยกเลิก" ของตัวเอง ให้กดที่นั่น
        else onClose();
        return;
      }

      // ป๊อปอัป "ดูทั้งหมด" ของการ์ด (ClampSection) อยู่นอกกล่องนี้ — ไม่ดึงโฟกัสกลับ
      if (e.key !== 'Tab' || visitsOpen || reportsOpen || openInvoiceId || familyOpen || document.querySelector('.clamp-pop')) return;

      const items = [...(boxRef.current?.querySelectorAll(FOCUSABLE) ?? [])].filter((el) => el.offsetParent !== null);
      if (items.length === 0) return;

      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === boxRef.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose, visitsOpen, reportsOpen, openInvoiceId, familyOpen, editing, cancelOpen, reportFormOpen]);

  // ตำแหน่งของเคสนี้ในรายการหน้าปัจจุบัน — ใช้ทำปุ่มดูเคสก่อนหน้า/ถัดไป
  const index = siblings.indexOf(caseId);
  const prevId = index > 0 ? siblings[index - 1] : null;
  const nextId = index >= 0 && index < siblings.length - 1 ? siblings[index + 1] : null;

  /** ทุก action ใช้ทางเดียวกัน: ยิง API -> โหลดเคสใหม่ -> บอกหน้ารายการให้รีเฟรช */
  async function run(action) {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
      onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // สถานะปลายทาง (ปิด/ยกเลิก) = ล็อกการจับคู่/แก้สถานะไว้ ต้องเปิดเคสใหม่ก่อน
  const terminal = item?.status === 'closed' || item?.status === 'cancelled';
  const status = item?.status;

  // เปิดตารางลงนัดให้เองครั้งเดียวต่อเคส เมื่อโหลดเคสที่ขอมาเสร็จแล้ว (มาจากหน้าเปิดเคส ?partner=)
  useEffect(() => {
    if (!sendPartnerId || !item || item.case_id !== caseId || terminal || autoVisits.current === caseId) return;
    autoVisits.current = caseId;
    setVisitPartnerId(sendPartnerId);
    setVisitsOpen(true);
  }, [sendPartnerId, item, caseId, terminal]);

  // ระบบนัดกะมีเฉพาะเคส Homecare — กายภาพบำบัดคิดเป็นแพ็คเกจเหมาครั้ง ไม่ต้องจัดกะรายวัน
  // เคสเก่าที่ service_kind ยังว่างถือเป็น Homecare (มีกะได้) — ดูจากแพ็คเกจกายภาพที่ผูกไว้จริงด้วย
  const isPhysio = item?.service_kind === 'physio' || item?.physio_package_id != null;

  // วันที่ยกเลิกไม่นับเป็นนัดที่จองไว้ แต่ยังเก็บไว้เป็นประวัติใน popup
  const bookedVisits = visits.filter((v) => v.status !== 'cancelled').length;
  const doneVisits = visits.filter((v) => v.status === 'done').length;
  /* วันหมดอายุแพ็กกายภาพ — แผงสรุปในช่องตารางนัด (16 พ.ย. 2569 · ตัวเดียวกับในตารางนัด)
     ดึงใหม่ทุกครั้งที่รายการนัดเปลี่ยน: วันหมดอายุนับจากวันเริ่ม/นัดแรก ลงนัดแรกแล้ววันจึงเกิด */
  const [packQuota, setPackQuota] = useState(null);
  /* รอให้ข้อมูลเคสนี้ (และรายการนัด) โหลดเสร็จก่อน — เดิมยิงตอนเปิด (ยังไม่มีนัด) แล้วยิงซ้ำทันทีที่นัดมาถึง
     ได้ผลเดียวกันสองรอบ (ตรวจความเร็ว 24 พ.ย. 2569) · นัดเปลี่ยนภายหลัง = ดึงใหม่เหมือนเดิม */
  const loadedCaseId = item?.case_id;
  useEffect(() => {
    if (!caseId || loadedCaseId !== caseId) { setPackQuota(null); return undefined; }
    let cancelled = false;
    api.physioQuota(caseId).then((q) => !cancelled && setPackQuota(q)).catch(() => !cancelled && setPackQuota(null));
    return () => { cancelled = true; };
  }, [caseId, visits, loadedCaseId]);
  /* (เดิม) ป้าย "เกินแพ็กที่ซื้อ N ครั้ง" — เอาออก 16 พ.ย. 2569: ลงนัดเกินแพ็กถูกล็อกแล้ว (ensurePhysioRoom)
     และช่องตารางนัดเปลี่ยนเป็นแผงสรุป "ใช้ไปแล้ว X / N" (PackSummary) ตามที่ผู้ใช้ขอ */


  /* กะที่ทำจบแล้วแต่ค่าจ้างยังไม่ได้อนุมัติ — ตอนปิดเคสคือจังหวะที่ผู้จัดการกำลังดูงานก้อนนี้อยู่พอดี
     จึงควรอนุมัติได้จากตรงนี้เลย ไม่ต้องไปตามหาในคิวรวมของทั้งบริษัททีหลัง */
  const pendingPay = visits.filter((v) => v.check_out_at && v.pay_status === 'pending');

  /* ปิดเคส — ปุ่มท้ายป๊อปอัป และปุ่มในแถบ "ใช้ครบแพ็กแล้ว" ของการ์ดตารางนัด (19 ธ.ค. 2569) ใช้ตัวเดียวกัน */
  async function confirmClose() {
    /* ปิดเคส = ตรึงค่าจ้างของกะที่ทำไปแล้ว — บอกให้รู้ตัวก่อนกด
       คนที่ไม่เห็นค่าจ้างไม่มีตัวเลขมาให้เทียบ (server ตัดออกจาก payload)
       จึงบอกแค่ว่าเกิดอะไรขึ้น ไม่ใช่ทึกทักว่า "ยังไม่ได้ระบุค่าจ้าง" ทั้งที่อาจระบุไว้แล้ว */
    const pay = !seePay
      ? '\nค่าจ้างของกะที่ทำไปแล้วจะถูกตรึงตามยอดของเคส'
      : item.staff_pay != null
        ? `\nค่าจ้างของกะที่ทำไปแล้วจะถูกตรึงตามยอดเคส ${formatBaht(item.staff_pay)}`
        : '\nเคสนี้ยังไม่ได้ระบุค่าจ้างพนักงาน — กะที่ทำไปแล้วจะยังไม่มียอด';

    /* ของค้างที่ต้องบอกก่อนปิด (server กันซ้ำอีกชั้นด้วย force)
       กะที่ยังไม่ถึงวันจะถูกยกเลิก ส่วนกะที่ค้างเช็คเอาท์จะไม่มีชั่วโมง/ค่าจ้างเลย */
    const today = todayTH();
    const upcoming = visits.filter(
      (v) => v.status === 'scheduled' && !v.check_in_at && v.visit_date >= today,
    ).length;
    const openShifts = visits.filter((v) => v.check_in_at && !v.check_out_at).length;
    const warn = [
      upcoming > 0 && `• ${upcoming} กะที่ยังไม่ถึงวันนัด จะถูกยกเลิก`,
      openShifts > 0 && `• ${openShifts} กะที่เช็คอินแล้วแต่ยังไม่เช็คเอาท์ จะไม่ถูกนับชั่วโมง/ค่าจ้าง`,
    ].filter(Boolean);
    /* ใบร่างที่ยังไม่ได้ออกให้ลูกค้า — ไม่ห้ามปิด (บางเคสไม่เก็บเงินจริง) แต่ต้องเห็นก่อนกด (ตรวจ 11 พ.ย. 2569)
       ไม่ส่งผลกับ force: server ถามซ้ำเฉพาะเรื่องกะค้าง */
    const drafts = invoices.filter((v) => v.status === 'draft');
    const billWarn = drafts.length > 0
      ? [`ใบแจ้งหนี้ ${drafts.map((v) => v.invoice_id).join(', ')} ยังเป็นร่าง ยังไม่ได้ออกให้ลูกค้า — ปิดแล้วอย่าลืมออกใบ`]
      : [];
    if (!(await ask({
      title: `ปิดเคส ${caseCode(item.case_id)}?`,
      detail: pay.trim() || undefined,
      items: [...warn.map((w) => w.replace(/^•\s*/, '')), ...billWarn],
      itemsTone: 'warn',
      note: 'เคสจะยังอยู่ในระบบเป็นประวัติ และเปิดใหม่ได้ภายหลัง',
      confirmLabel: 'ปิดเคส',
    }))) return;
    run(() => api.closeCase(item.case_id, today, warn.length > 0));
  }

  /* รายชื่อพนักงานที่ตรงกับระดับ/สายบริการของเคสนี้ — กติกาเดียวกับหน้าเปิดเคส (ดู positionsForCase)
     คนที่ถือเคสอยู่ตอนนี้ต้องอยู่ในรายการเสมอ ไม่งั้นช่องจะว่างทั้งที่มีคนรับอยู่ */
  /* พนักงานของเคสเป็นรายชื่อเดียวเท่ากันหมด ไม่แบ่งคนหลัก/คนรองบนหน้าจอ
     แต่ข้างในยังต้องมีหนึ่งคนถูกอ้างที่ cases.assigned_to เพราะสถานะเคส (จับคู่แล้ว/กำลังให้บริการ)
     และกะที่ไม่ได้ระบุคนต้องรู้ว่าตกเป็นของใคร — ระบบเลือกให้เอง (คนแรกที่เพิ่ม) ไม่ต้องมาตั้งเอง
     ถอดคนนั้นออกเมื่อไหร่ คนถัดไปในรายการจะถูกเลื่อนขึ้นแทนอัตโนมัติ (ดู unassign ใน repo) */
  const caseStaff = item?.assigned_to
    ? [
        {
          employee_id: item.assigned_to,
          name: item.assigned_name,
          position: item.assigned_position,
          phone: item.assigned_phone,
          added_at: item.assigned_at,
          is_anchor: true, // คนที่ระบบอ้างอยู่ — ถอดออกต้องใช้เส้นอื่น (ไม่ต่างกันสำหรับคนใช้)
        },
        ...team,
      ]
    : team;

  // คนที่อยู่ในเคสนี้อยู่แล้ว (หลักหรือในทีม) กดเพิ่มซ้ำไม่ได้ — server กันไว้อีกชั้นด้วย 409
  const alreadyInCase = Boolean(pick) && caseStaff.some((m) => m.employee_id === pick);

  const wantedPositions = item ? positionsForCase(item) : null;
  /* เลือกได้เฉพาะสายดูแล/สายบำบัด (server ส่ง can_take_cases มา และกันซ้ำตอนบันทึก)
     staff ยังเก็บทุกคนไว้ — เคสเก่าที่ผู้รับผิดชอบเป็นสายสำนักงานยังต้องโชว์ชื่อเดิมได้ */
  const fieldStaff = staff.filter((e) => e.can_take_cases);
  const matchingStaff = wantedPositions ? fieldStaff.filter((e) => wantedPositions.includes(e.position)) : fieldStaff;
  /* ตำแหน่งสูงกว่าแพ็กเกจไปแทนได้ (19 ธ.ค. 2569 · เช่นซื้อ NA ส่ง PN/RN) — ต่อท้ายเป็นกลุ่มที่สองใน StaffPicker
     ตำแหน่งที่ต่ำกว่ายังไม่โชว์ · ไม่มีปุ่มดูทุกตำแหน่ง และไม่ถอยไปแสดงทุกคนเมื่อไม่มีใครตรง */
  const coverPositions = item ? coverPositionsForCase(item) : null;
  const coverStaff = coverPositions ? fieldStaff.filter((e) => coverPositions.includes(e.position)) : [];
  const baseStaff = [...matchingStaff, ...coverStaff];
  const shownStaff =
    item?.assigned_to && !baseStaff.some((e) => e.employee_id === item.assigned_to)
      ? [...baseStaff, ...staff.filter((e) => e.employee_id === item.assigned_to)]
      : baseStaff;

  /* กะถัดไปที่ยังต้องไป — ปุ่ม "ส่งเตือน" ท้ายหน้าต่างเตือนกะนี้ (เงื่อนไขเดียวกับปุ่มรายกะใน CaseVisits)
     อยากเตือนกะอื่นให้กดที่แถวกะนั้นใน popup รายการกะ */
  const nextVisit = visits
    .filter((v) => v.status === 'scheduled' && !v.check_in_at && v.visit_date >= todayTH())
    .sort((a, b) => `${a.visit_date} ${a.planned_start ?? ''}`.localeCompare(`${b.visit_date} ${b.planned_start ?? ''}`))[0];

  /** ส่งเตือนนัดทาง LINE เอง — ไม่เปลี่ยนข้อมูลเคส จึงไม่ผ่าน run() · ข้อความเข้าคิว ส่งจริงเมื่อระบบแชทมารับ */
  async function remindNext() {
    if (!nextVisit) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.remindVisit(item.case_id, nextVisit.visit_id);
      const parts = [res.staff && `พนักงาน ${res.staff}`, res.family && `ญาติ/ลูกค้า ${res.family}`].filter(Boolean);
      toast(`เข้าคิวส่งเตือนแล้ว — ${parts.join(' · ')} คน`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  /**
   * ยกเลิกเคส — ยืนยันด้วยฟอร์มในหน้า ไม่ใช่ prompt()
   *
   * prompt() ถูกเบราว์เซอร์บล็อกได้ (คนใช้ติ๊ก "ไม่ให้หน้านี้สร้างกล่องอีก" หรือบนมือถือบางตัว)
   * พอโดนบล็อกมันคืน null เงียบๆ ปุ่มเลยกดแล้วไม่เกิดอะไรขึ้นเลย ไม่ยิง API ไม่มีข้อความ
   * เหมือนปุ่มเสีย — ฟอร์มรับชำระเงินใน InvoiceModal ย้ายออกจาก prompt() ไปแล้วด้วยเหตุผลเดียวกัน
   */
  function cancelCase() {
    run(async () => {
      const res = await api.cancelCase(item.case_id, cancelReason.trim() || null, Number(cancelReasonId) || null);
      setCancelOpen(false);
      setCancelReason('');
      setCancelReasonId('');
      /* แพ็กกายภาพที่เก็บเงินรวมในใบ Homecare — ใบที่ออก/รับเงิน/แบ่งมัดจำไปแล้ว ระบบแก้ให้ไม่ได้
         ยังเรียกเก็บค่าแพ็กที่เพิ่งยกเลิกอยู่ → เด้งเตือนทันทีให้ออกใบลดหนี้ (ผู้ใช้เลือก 11 พ.ย. 2569) */
      const held = res?.bundle_invoices_to_credit ?? [];
      if (held.length > 0) {
        ask({
          notice: true,
          title: 'ใบแจ้งหนี้ของเคส Homecare ยังเรียกเก็บค่าแพ็กนี้อยู่',
          detail: 'ยกเลิกแพ็กแล้ว แต่ใบด้านล่างออกไปแล้ว/รับเงินแล้ว/แบ่งมัดจำแล้ว ระบบจึงไม่ได้ลบค่าแพ็กออกให้',
          items: held.map((inv) => `ใบ ${inv.invoice_id}${inv.status === 'draft' ? ' (ใบร่างที่แก้ไว้เอง/แบ่งงวด)' : ''}`),
          itemsTone: 'warn',
          note: 'ให้ออก "ใบลดหนี้" ที่ใบนั้น (หรือแก้ใบเอง ถ้ายังเป็นใบร่าง) — ไม่งั้นลูกค้าจะถูกเก็บเงินค่าแพ็กที่ยกเลิกไปแล้ว',
        });
      }
    });
  }

  return (
    <div className="modal-backdrop" onClick={requestClose}>
      <div
        className="modal detail-modal case-modal"
        role="dialog"
        aria-modal="true"
        aria-label="รายละเอียดเคส"
        tabIndex={-1}
        ref={boxRef}
        onClick={(e) => e.stopPropagation()}
      >
        {!item && !error && <p className="muted modal-loading">กำลังโหลด…</p>}
        {!item && error && <pre className="error modal-loading">{error}</pre>}

        {item && (
          <>
            <header className="modal-head">
              <div>
                {/* ดีไซน์ v2: สถานะ + รหัสเคสแถวบนสุด แล้วค่อยชื่อ — ข้อมูลเดิมทุกตัว แค่สลับลำดับ */}
                <div className="cm-head-top">
                  <CaseStatus c={item} />
                  <p className="mono muted">{caseCode(item.case_id)}</p>
                </div>
                <h2>
                  {serviceName(item) ?? <span className="muted">ไม่ระบุบริการ</span>}
                  {/* server รุ่นเก่า (ไม่มี physio_addons) — บอกแพ็กที่เก็บเงินรวมแบบเดิม */}
                  {!item.physio_addons && bundledPhysioText(item) && <span className="muted"> + {bundledPhysioText(item)}</span>}
                </h2>
                <p className="muted cm-head-sub">{item.customer_name ?? item.client_name}</p>
                {chatUrl && (
                  <a className="btn tiny primary" style={{ marginLeft: 8 }} href={chatUrl} target="_blank" rel="noreferrer">
                    💬 เปิดห้องแชทลูกค้า (Admin)
                  </a>
                )}
                {/* แพ็กกายภาพเสริมทุกแพ็ก (รวมใบ/ใบแยก) — กล่องเต็มความกว้างใต้บรรทัด "ลูกค้า · สถานะ" (จัดผังใหม่ 10 พ.ย. 2569)
                    เดิมวางก่อนชื่อลูกค้า หัวป๊อปอัปเป็น flex ห่อบรรทัด บรรทัดแพ็กเลยไปเบียดชื่อลูกค้า แล้วดันสถานะตกบรรทัด */}
                <AddonLines addons={item.physio_addons} showStaff />
                {/* สายของเคสต่อเนื่อง — กดไปรอบก่อน/รอบถัดไปได้ */}
                {(item.renewed_from || item.renewed_to || item.round_no > 1) && (
                  <p className="case-rounds muted">
                    รอบที่ {item.round_no ?? 1}
                    {item.renewed_from && (
                      <> · ต่อจาก <Link className="link mono" to={`/cases?open=${item.renewed_from}`} state={{ fromCase: item.case_id }}>{caseCode(item.renewed_from)} (รอบที่ {(item.round_no ?? 1) - 1})</Link></>
                    )}
                    {item.renewed_to && (
                      <> · ต่อเป็น <Link className="link mono" to={`/cases?open=${item.renewed_to}`} state={{ fromCase: item.case_id }}>{caseCode(item.renewed_to)} (รอบที่ {(item.round_no ?? 1) + 1})</Link></>
                    )}
                  </p>
                )}
                {/* แพ็กกายภาพเสริม — กลับไปเคส Homecare ที่ซื้อแพ็กนี้เพิ่ม (รหัส KN เดียวกัน จึงบอกสายบริการด้วย) */}
                {item.addon_of && (
                  <p className="case-rounds muted">
                    แพ็กกายภาพเสริมของ <Link className="link" to={`/cases?open=${item.addon_of}`} state={{ fromCase: item.case_id }}>เคส Homecare {caseCode(item.addon_of)}</Link>
                    {/* ต่อเคส Homecare แล้ว — จองย้ายไปรอบใหม่ ย้ายจริงเมื่อรอบนั้นเริ่ม (วิธี A แบบจองย้าย) */}
                    {item.addon_next && (
                      <> · <Link className="link" to={`/cases?open=${item.addon_next}`} state={{ fromCase: item.case_id }}>
                        จะย้ายไปรอบที่ {item.addon_next_round ?? 'ถัดไป'}
                      </Link> เมื่อรอบนั้นเริ่ม</>
                    )}
                    {/* ผูกผิด → ยกเลิกได้เอง (เฉพาะใบแยก — แพ็กที่รวมใบแล้วมีบรรทัดในใบของ Homecare ต้องให้การเงินแยกใบก่อน) */}
                    {!item.bill_with_parent && (
                      <>
                        {' · '}
                        <button
                          type="button"
                          className="btn link-btn"
                          disabled={busy}
                          onClick={async () => {
                            if (!(await ask({
                              title: 'ยกเลิกการผูกกับเคส Homecare?',
                              items: [
                                'เคสกายภาพนี้กลับเป็นเคสแยก ขึ้นเป็นแถวของตัวเองในรายการเคส',
                                'ใบแจ้งหนี้ นัด และค่าจ้างของเคสนี้ไม่เปลี่ยน',
                                'ผูกใหม่ภายหลังได้',
                              ],
                              confirmLabel: 'ยกเลิกการผูก',
                              danger: true,
                            }))) return;
                            run(async () => {
                              await api.unlinkAddon(item.case_id);
                              toast('ยกเลิกการผูกแล้ว — เคสกายภาพนี้กลับเป็นเคสแยก');
                            });
                          }}
                        >
                          ยกเลิกการผูก
                        </button>
                      </>
                    )}
                  </p>
                )}
              </div>

              <div className="modal-head-side">
                <div className="modal-head-actions">
                  {/* ไล่ดูทีละเคสได้โดยไม่ต้องปิด-เปิดใหม่ (เฉพาะเคสที่อยู่ในหน้ารายการปัจจุบัน) */}
                  {siblings.length > 1 && (
                    <span className="modal-nav">
                      <button className="btn icon-btn" disabled={!prevId || busy} onClick={() => onNavigate?.(prevId)} title="เคสก่อนหน้า" aria-label="เคสก่อนหน้า"><LineIcon name="chevron-left" /></button>
                      <button className="btn icon-btn" disabled={!nextId || busy} onClick={() => onNavigate?.(nextId)} title="เคสถัดไป" aria-label="เคสถัดไป"><LineIcon name="chevron-right" /></button>
                    </span>
                  )}
                  <button className="modal-close" onClick={requestClose} aria-label="ปิด">×</button>
                </div>
                {/* ปุ่มย้อนกลับ มุมขวาล่างของหัวป๊อปอัป: มาจากเคสอื่นในป๊อปอัป → ถอยกลับเคสนั้น
                    เปิดแพ็กกายภาพเสริมตรง ๆ (ไม่มีประวัติให้ถอย) → ลิงก์ไปเคส Homecare */}
                {fromCase ? (
                  <button type="button" className="modal-crumb-back" onClick={() => navigate(-1)}>
                    <LineIcon name="chevron-left" />{fromCase === item.addon_of ? 'เคส Homecare' : 'ย้อนกลับ'}
                  </button>
                ) : item.addon_of && (
                  <Link className="modal-crumb-back" to={`/cases?open=${item.addon_of}`}>
                    <LineIcon name="chevron-left" />เคส Homecare
                  </Link>
                )}
              </div>
            </header>

            <div className="modal-body">
              {error && <p className="error">{error}</p>}

              {/* เคสกายภาพที่เปิดแยกไว้ ทั้งที่คนเดียวกันมีเคส Homecare เดินอยู่ — เสนอให้ผูกเป็นแพ็กเสริม
                  ผูกแล้วรายการเคสรวมเป็นแถวเดียวกับ Homecare · ใบแจ้งหนี้/นัด/ค่าจ้างยังอยู่ที่เคสนี้เหมือนเดิม */}
              {itemKind === 'physio' && !item.addon_of && linkParents.length > 0 && (
                <div className="link-addon-hint">
                  <p>
                    <strong>ผู้รับบริการคนนี้มีเคส Homecare ที่ยังให้บริการอยู่</strong> — ผูกเคสกายภาพนี้เป็นแพ็กเสริมของเคส Homecare
                    แล้วรายการเคสจะแสดงเป็นแถวเดียวกัน (ใบแจ้งหนี้ นัด และค่าจ้างยังแยกเหมือนเดิม)
                  </p>
                  <div className="link-addon-actions">
                    {linkParents.map((p) => {
                      const label = [p.format_name, p.grade_name].filter(Boolean).join(' · ') || 'Homecare';
                      return (
                        <button
                          key={p.case_id}
                          type="button"
                          className="btn tiny primary"
                          disabled={busy}
                          onClick={async () => {
                            if (!(await ask({
                              title: `ผูกเคสกายภาพนี้เป็นแพ็กเสริมของ Homecare "${label}"?`,
                              items: [
                                'รายการเคสแสดงเป็นแถวเดียวกับเคส Homecare',
                                'ใบแจ้งหนี้ยังแยกเหมือนเดิม — รวมใบได้ภายหลังจากหน้าเคส Homecare',
                                'นัดและค่าจ้างยังจัดการในเคสนี้',
                              ],
                              confirmLabel: 'ผูกเป็นแพ็กเสริม',
                            }))) return;
                            run(async () => {
                              await api.linkAddon(item.case_id, p.case_id);
                              toast(`ผูกเป็นแพ็กเสริมของเคส Homecare ${caseCode(p.case_id)} แล้ว`);
                            });
                          }}
                        >
                          ผูกกับ {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* ดีไซน์ v2: การ์ดสี่ใบแรกเป็นสองคอลัมน์ — ซ้าย ผู้รับบริการ + ตารางกะ · ขวา การใช้บริการ + รายละเอียดเคส
                  (จอแคบเรียงเป็นคอลัมน์เดียวตามลำดับนี้) · ส่วนอื่นเต็มความกว้างเหมือนเดิม */}
              <div className="cm-grid">
              <div className="cm-col">
              <ClampSection title="รายละเอียดผู้รับบริการ">
                <h3>รายละเอียดผู้รับบริการ</h3>
                <div className="field-grid">
                  <Field label="ชื่อผู้รับบริการ" value={item.client_name} />
                  <Field label="เพศ / อายุ" value={genderAge(item)} />
                  <Field label="น้ำหนัก / ส่วนสูง" value={weightHeight(item)} />
                </div>
                {/* แพ้ยา/แพ้อาหาร มีที่แฟ้มผู้รับบริการที่เดียว (ไม่ได้คัดลอกลงเคส) — อ่านสดมาแสดงคู่กัน */}
                {(item.patient_allergies || item.patient_food_allergies) && (
                  <p className="allergy-alert">
                    <LineIcon name="alert" className="text-ico" />
                    {item.patient_allergies && <>แพ้ยา: {item.patient_allergies}</>}
                    {item.patient_allergies && item.patient_food_allergies && ' · '}
                    {item.patient_food_allergies && <>แพ้อาหาร: {item.patient_food_allergies}</>}
                  </p>
                )}
                <Field label="โรคประจำตัว" value={item.medical_history} />
                {/* snapshot ในเคสไม่ตรงกับแฟ้มผู้รับบริการแล้ว — พนักงานภาคสนามเห็นของล่าสุดอยู่
                    แต่ที่นี่ยังโชว์ snapshot เพราะเป็นข้อมูล ณ วันเปิดเคส จึงต้องบอกให้รู้ว่าต่างกัน */}
                {item.medical_history_stale && (
                  <p className="notice">
                    แฟ้มผู้รับบริการถูกแก้หลังเปิดเคส — ปัจจุบันคือ “{item.patient_medical_history || 'ไม่ได้ระบุ'}”
                    {' '}(พนักงานภาคสนามเห็นข้อมูลล่าสุดนี้แล้ว)
                  </p>
                )}
                {/* ดีไซน์ v2: อาการปัจจุบันอยู่ในกล่องพื้นอ่อน — เป็นข้อมูลที่คนเปิดเคสมาอ่านก่อน */}
                <div className="cm-soft"><Field label="อาการปัจจุบัน" value={item.current_symptoms} /></div>
                {item.medical_devices && <Field label="อุปกรณ์ / สายต่างๆ" value={item.medical_devices} />}
                <Field label="จุดประสงค์ในการดูแล" value={item.care_goal} />
              </ClampSection>

              {/* Homecare = ตารางกะ (วัน+เวลา+คน) · กายภาพ = ตารางนัดเข้าคอร์ส (นับ X/N ครั้ง) */}
              <ClampSection title={isPhysio ? 'ตารางนัด' : 'ตารางกะ'}>
                {/* ดีไซน์ v2: ปุ่มเปิดตารางย้ายขึ้นหัวการ์ด (ปุ่มเดิม การทำงานเดิม) */}
                <div className="section-head">
                  <h3>{isPhysio ? 'ตารางนัด' : 'ตารางกะ'}</h3>
                  <button className="btn tiny cm-sched-btn" onClick={() => setVisitsOpen(true)}>
                    <LineIcon name="calendar" className="text-ico" />
                    {terminal
                      ? (isPhysio ? 'ดูตารางนัด' : 'ดูตารางกะ')
                      : (isPhysio ? 'ลงนัด' : 'นัดกะ')}
                  </button>
                </div>
                {/* แผงสรุปเดียวกับบนสุดของตารางนัด (ผู้ใช้ขอ 16 พ.ย. 2569) — ใช้ไปแล้ว X / N + แถบ + วันหมดอายุ
                    แพ็กกายภาพโชว์เสมอ (0 / 20 ก็บอกสิทธิ์ที่มี) · Homecare ยังไม่มีกะ = ข้อความเดิม */}
                <div className="visit-summary pack-row">
                  {packQuota?.sessions > 0 ? (
                    /* มีเพดาน: กายภาพ = ครั้ง · Homecare = วันของรูปแบบบริการ (attended = วันที่ไปจริง) */
                    <PackSummary
                      plain
                      used={isPhysio ? doneVisits + (packQuota.carried ?? 0) : packQuota.attended /* server รวมยอดยกมาแล้ว */}
                      carried={packQuota.carried ?? 0}
                      total={packQuota.sessions}
                      unitWord={packQuota.unit ?? (isPhysio ? 'ครั้ง' : 'วัน')}
                      expiresOn={packQuota?.expires_on ?? null}
                      today={todayTH()}
                    />
                  ) : isPhysio && item.physio_sessions > 0 ? (
                    <PackSummary plain used={doneVisits} total={item.physio_sessions} unitWord="ครั้ง" today={todayTH()} />
                  ) : bookedVisits === 0 ? (
                    <p className="muted">{isPhysio ? 'ยังไม่ได้ลงนัด' : 'ยังไม่ได้นัดกะ'}</p>
                  ) : (
                    <PackSummary plain used={doneVisits} total={bookedVisits} unitWord={isPhysio ? 'ครั้ง' : 'กะ'} today={todayTH()} />
                  )}
                </div>

                {/* ค่าจ้างของกะที่ทำไปแล้วยังไม่เข้าพนักงานจนกว่าจะอนุมัติ — อนุมัติทั้งเคสได้จากที่นี่
                    (ไล่ทีละกะได้ที่หน้า "การมาทำงาน → รออนุมัติค่าจ้าง") */}
                {/* seePay = หมวด money — ปุ่มนี้อนุมัติค่าจ้างทั้งเคสรวดเดียว เส้น API ก็ปิดไว้เหมือนกัน
                    ถ้าไม่ซ่อน HR/Admin HC จะเห็นปุ่มแล้วกดเจอแถบแดง (ตรวจรอบ 10) */}
                {seePay && pendingPay.length > 0 && (
                  <div className="visit-summary approve-row">
                    <p className="muted">
                      <strong>รออนุมัติ {pendingPay.length} กะ</strong>
                      <span className="cell-sub">
                        กะที่อนุมัติแล้วคือฐานที่ใช้แบ่งค่าจ้างของเคส — ต้องอนุมัติก่อนจึงจะปล่อยเงินได้
                      </span>
                    </p>
                    <button
                      className="btn primary"
                      disabled={busy}
                      onClick={async () => {
                        if (!(await ask({ title: `อนุมัติ ${pendingPay.length} กะ?`, confirmLabel: 'อนุมัติ' }))) return;
                        run(async () => {
                          const { changed } = await api.approveCasePay(item.case_id);
                          toast(`อนุมัติแล้ว ${changed} กะ`);
                        });
                      }}
                    >
                      อนุมัติทั้งหมด
                    </button>
                  </div>
                )}

                {/* ใช้ครบแพ็กแล้ว (ผู้ใช้ขอ 19 ธ.ค. 2569) — สถานะขึ้น "รอยืนยันปิดเคส" แล้ว บอกทางไปต่อตรงที่เห็นคำว่า "ครบแล้ว"
                    อยู่ใต้แถวอนุมัติค่าจ้าง: ลำดับงานคืออนุมัติกะก่อน แล้วค่อยปิด/ต่อเคส · ไม่ปิดให้เอง (ปิด = ตรึงค่าจ้าง ยกเลิกนัดค้าง) */}
                {!terminal && item.pack_used_up && (
                  <div className="visit-summary approve-row pack-done-row">
                    <p className="muted">
                      <strong>ใช้ครบแพ็กแล้ว</strong>
                      <span className="cell-sub">
                        ลูกค้าใช้บริการต่อ = ต่อเคส · จบงานแล้ว = ปิดเคส
                      </span>
                    </p>
                    <div className="pack-done-actions">
                      {!item.renewed_to && (
                        <Link className="btn" to={`/cases/new?renew=${item.case_id}`}>ต่อเคส</Link>
                      )}
                      <button className="btn primary" disabled={busy} onClick={confirmClose}>
                        ปิดเคส
                      </button>
                    </div>
                  </div>
                )}

                {/* นัดถัดไป + กะใกล้วันนี้ (แบบ A · ผู้ใช้เลือก 19 ธ.ค. 2569) — แถวงานที่ต้องกด (อนุมัติ/ปิดเคส) มาก่อน
                    รายการล่างใส่แถวเท่าที่พอดีการ์ด (SchedulePeek วัดเอง) */}
                <SchedulePeek
                  visits={visits}
                  today={todayTH()}
                  isPhysio={isPhysio}
                />
              </ClampSection>
              </div>

              <div className="cm-col">
              <ClampSection title="รายละเอียดการใช้บริการ">
                <h3>รายละเอียดการใช้บริการ</h3>
                {/* 3 ช่องนี้เอาออกจากฟอร์มเปิดเคสแล้ว — โชว์เฉพาะเคสเก่าที่เคยกรอกไว้ ไม่ขึ้น "ไม่ได้ระบุ" ทั้งที่กรอกไม่ได้ */}
                {(item.service_start_preference || item.client_phone) && (
                  <div className="field-grid">
                    {item.service_start_preference && <Field label="วัน/เวลาที่สะดวกเริ่มใช้บริการ" value={item.service_start_preference} />}
                    {item.client_phone && <Field label="เบอร์ติดต่อคุณญาติ" value={formatPhone(item.client_phone)} />}
                  </div>
                )}
                <Field label="ที่อยู่สถานที่ดูแล" value={item.address} />
                <CaseLocationLink key={`${item.geo_lat},${item.geo_lng}`} item={item} />
                {item.nurse_call_preference && (
                  <Field label="วัน/เวลาที่สะดวกให้พยาบาลโทรประเมินและรับเคส" value={item.nurse_call_preference} />
                )}
              </ClampSection>

              <ClampSection title="รายละเอียดเคส">
                <div className="section-head">
                  <h3>รายละเอียดเคส</h3>
                  {/* เคสที่ปิด/ยกเลิกแล้วเป็นข้อเท็จจริงที่จบไปแล้ว — ต้องเปิดเคสใหม่ก่อนถึงจะแก้ได้ */}
                  {!editing && !terminal && (
                    <span className="section-actions">
                      {/* เพิ่มหัตถการ/อุปกรณ์เสริมได้จากตรงนี้เลย (popup) — แพ็กกายภาพที่เก็บเงินรวมในใบของเคส Homecare
                          เพิ่มที่เคส Homecare แทน (server ก็กัน) */}
                      {!item.bill_with_parent && (
                        <>
                          <button className="btn tiny" onClick={() => setChargeMode('procedure')}>+ หัตถการ</button>
                          <button className="btn tiny" onClick={() => setChargeMode('equipment')}>+ อุปกรณ์เสริม</button>
                        </>
                      )}
                      <button className="btn tiny" onClick={() => setEditing(true)}>แก้ด่วน</button>
                    </span>
                  )}
                </div>

                {editing && (
                  <QuickEdit
                    item={item}
                    onCancel={() => setEditing(false)}
                    onDone={() => {
                      setEditing(false);
                      run(() => Promise.resolve()); // โหลดเคสใหม่ + บอกหน้ารายการให้รีเฟรช
                    }}
                  />
                )}

                {/* จัดใหม่ 17 พ.ย. 2569: บริการเต็มแถว · วันที่เรียงกันแถวเดียว · เงินทั้งหมดรวมในกล่องค่าใช้จ่าย (CostBreakdown) */}
                <div className="field-grid">
                  <Field
                    wide
                    label="บริการ"
                    value={serviceLine(item) && (
                      <>
                        {/* รหัสแพ็คเกจ (20 พ.ย. 2569) — Homecare มาจากช่องเรทที่ตรงกับเคส · กายภาพจากแพ็คที่ผูกไว้ */}
                        {(item.physio_package_id ? item.physio_package_code : item.pkg_rate_code) && (
                          <span className="pkg-code" title="รหัสแพ็คเกจ">
                            {item.physio_package_id ? item.physio_package_code : item.pkg_rate_code}
                          </span>
                        )}
                        {serviceLine(item)}
                        {/* ลูกค้าใช้บริการ/จ่ายเงินไปบางส่วนก่อนมีในระบบ — ยอดยกมาอยู่ในแผงสรุปแพ็กและกล่องค่าใช้จ่าย */}
                        {item.joined_midway && <span className="badge midway-badge">เข้าระบบกลางทาง</span>}
                      </>
                    )}
                  />
                  <Field label="วันเริ่ม" value={item.start_date && formatDate(item.start_date)} />
                  <Field label="วันสิ้นสุด" value={item.end_date && formatDate(item.end_date)} />
                  {item.started_at && (
                    <Field label="เริ่มให้บริการเมื่อ" value={formatDate(item.started_at)} />
                  )}
                  {item.status === 'closed' && (
                    <Field label="ปิดเคสเมื่อ" value={item.closed_at && formatDate(item.closed_at)} />
                  )}
                  {item.status === 'cancelled' && (
                    <Field label="ยกเลิกเมื่อ" value={item.cancelled_at && formatDate(item.cancelled_at)} />
                  )}
                  {/* Homecare ได้ VN เคสละหนึ่งเลข (ออกตอนลงนัดครั้งแรก) · กายภาพมี VN รายนัดในตารางนัด */}
                  {item.vn && <Field label="เลข VN" value={item.vn} mono />}
                </div>
                <CostBreakdown item={item} seePay={seePay} />
                {item.status === 'cancelled' && <Field label="เหตุผลที่ยกเลิก" value={item.cancel_reason} />}
                <Field label="หมายเหตุ" value={item.note} />
              </ClampSection>
              </div>
              </div>

              {/* แพ็กกายภาพเสริม (เฉพาะเคส Homecare) — ลูกค้าซื้อคอร์สกายภาพเพิ่มระหว่างใช้ Homecare
                  เปิดเป็นเคสกายภาพแยกที่ผูกกลับมาที่นี่ ไม่ยัดลงเคสนี้ เพราะเคสหนึ่งใบมีได้บริการเดียว:
                  ค่าบริการ ใบแจ้งหนี้ ค่าจ้าง โควตาจำนวนครั้ง และเลข VN รายนัดของกายภาพคิดต่อเคส
                  เคสปิด/ยกเลิกแล้ว = เพิ่มไม่ได้ (server ก็กัน) แต่ยังโชว์แพ็กที่เคยซื้อไว้ */}
              {serviceKindOf(item) === 'homecare' && (!terminal || physioAddons?.length > 0) && (
                <ClampSection title="แพ็กกายภาพเสริม">
                  <h3>แพ็กกายภาพเสริม</h3>
                  {physioAddons?.length > 0 && (
                    <ul className="addon-cases">
                      {physioAddons.map((a) => {
                        const stage = caseStage(a);
                        return (
                          <li key={a.case_id}>
                            <div>
                              <strong>{a.physio_package_name ?? 'แพ็คเกจกายภาพบำบัด'}</strong>
                              <span className="cell-sub">
                                นัดแล้ว {a.booked}{a.physio_sessions ? ` / ${a.physio_sessions}` : ''} ครั้ง
                                {' · '}มาแล้ว {a.attended} ครั้ง
                                {a.start_date && ` · เริ่ม ${formatDate(a.start_date)}`}
                                {a.bill_with_parent ? ' · เก็บเงินรวมในใบแจ้งหนี้ของเคสนี้' : ' · ใบแจ้งหนี้แยก'}
                                {a.addon_next && ` · จะย้ายไปรอบที่ ${a.addon_next_round ?? 'ถัดไป'} เมื่อรอบนั้นเริ่ม`}
                              </span>
                            </div>
                            <span className={`badge case-${stage.key}`}>{stage.label}</span>
                            {/* แพ็กที่เปิดแยกไว้ → รวมเป็นส่วนหนึ่งของเคสนี้ (ไม่ขึ้นเป็นเคสแยก · เก็บเงินในใบของเคสนี้)
                                server ตรวจว่ารวมได้จริง (ใบของแพ็กยังเป็นร่าง · ใบของเคสนี้ยังรับบรรทัดเพิ่มได้) */}
                            {!a.bill_with_parent && !terminal && a.status !== 'cancelled' && a.status !== 'closed' && (
                              <button
                                className="btn tiny"
                                disabled={busy}
                                onClick={async () => {
                                  if (!(await ask({
                                    title: `รวม "${a.physio_package_name ?? 'แพ็กกายภาพ'}" เข้าเป็นส่วนหนึ่งของเคสนี้?`,
                                    items: [
                                      'ไม่ขึ้นเป็นเคสแยกในรายการเคสอีก',
                                      'เก็บเงินเป็นบรรทัดในใบแจ้งหนี้ของเคสนี้ (มัดจำหักจากค่า Homecare)',
                                      'ใบร่างของแพ็กจะถูกลบ',
                                    ],
                                    confirmLabel: 'รวมเข้าเคสนี้',
                                  }))) return;
                                  run(async () => {
                                    await api.bundleIntoParent(a.case_id);
                                    setPhysioAddons(await api.physioAddons(caseId));
                                    toast('รวมแพ็กกายภาพเข้าเคสนี้แล้ว — ใบแจ้งหนี้ของเคสนี้มีบรรทัดแพ็กให้แล้ว');
                                  });
                                }}
                              >
                                รวมเข้าเคสนี้
                              </button>
                            )}
                            <Link className="btn tiny" to={`/cases?open=${a.case_id}`} state={{ fromCase: item.case_id }}>{a.bill_with_parent ? 'นัด/รายละเอียด' : 'เปิดเคส'}</Link>
                            {/* ผูกผิด → ยกเลิกได้ (เฉพาะใบแยก · server กันซ้ำ) */}
                            {!a.bill_with_parent && (
                              <button
                                type="button"
                                className="btn tiny"
                                disabled={busy}
                                onClick={async () => {
                                  if (!(await ask({
                                    title: `ยกเลิกการผูก "${a.physio_package_name ?? 'แพ็กกายภาพ'}" กับเคสนี้?`,
                                    items: [
                                      'แพ็กกลับเป็นเคสกายภาพแยก ขึ้นเป็นแถวของตัวเองในรายการเคส',
                                      'ใบแจ้งหนี้ นัด และค่าจ้างของแพ็กไม่เปลี่ยน',
                                    ],
                                    confirmLabel: 'ยกเลิกการผูก',
                                    danger: true,
                                  }))) return;
                                  run(async () => {
                                    await api.unlinkAddon(a.case_id);
                                    setPhysioAddons(await api.physioAddons(caseId));
                                    await loadLinkOptions();
                                    toast('ยกเลิกการผูกแล้ว — แพ็กกลับเป็นเคสกายภาพแยก');
                                  });
                                }}
                              >
                                ยกเลิกการผูก
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {/* เคสกายภาพของคนเดียวกันที่เปิดแยกไว้ก่อน (ไม่ได้เปิดจาก "+ เพิ่มแพ็กกายภาพ") — ผูกเข้าเคสนี้ได้ (10 พ.ย. 2569) */}
                  {linkable.length > 0 && (
                    <div className="link-addon-hint">
                      <p>
                        <strong>เคสกายภาพของผู้รับบริการคนนี้ที่เปิดแยกไว้</strong> — ผูกเป็นแพ็กเสริมของเคสนี้
                        แล้วรายการเคสจะแสดงเป็นแถวเดียวกัน (ใบแจ้งหนี้ยังแยก — รวมใบได้ด้วยปุ่ม "รวมเข้าเคสนี้" หลังผูก)
                      </p>
                      <ul className="addon-cases">
                        {linkable.map((a) => {
                          const stage = caseStage(a);
                          const name = a.physio_package_name ?? 'เคสกายภาพ';
                          return (
                            <li key={a.case_id}>
                              <div>
                                <strong>{name}</strong>
                                <span className="cell-sub">
                                  {[
                                    a.physio_sessions && `${a.physio_sessions} ครั้ง`,
                                    a.fee != null && formatBaht(a.fee),
                                    a.start_date && `เริ่ม ${formatDate(a.start_date)}`,
                                  ].filter(Boolean).join(' · ') || 'ยังไม่ระบุวันเริ่ม'}
                                </span>
                              </div>
                              <span className={`badge case-${stage.key}`}>{stage.label}</span>
                              <button
                                type="button"
                                className="btn tiny primary"
                                disabled={busy}
                                onClick={async () => {
                                  if (!(await ask({
                                    title: `ผูก "${name}" เป็นแพ็กเสริมของเคสนี้?`,
                                    items: [
                                      'รายการเคสแสดงเป็นแถวเดียวกับเคสนี้',
                                      'ใบแจ้งหนี้ยังแยกเหมือนเดิม — กด "รวมเข้าเคสนี้" ภายหลังถ้าจะเก็บเงินรวมใบ',
                                      'นัดและค่าจ้างยังจัดการในเคสกายภาพนั้น',
                                    ],
                                    confirmLabel: 'ผูกเข้าเคสนี้',
                                  }))) return;
                                  run(async () => {
                                    await api.linkAddon(a.case_id, item.case_id);
                                    setPhysioAddons(await api.physioAddons(caseId));
                                    await loadLinkOptions();
                                    toast(`ผูก "${name}" เป็นแพ็กเสริมของเคสนี้แล้ว`);
                                  });
                                }}
                              >
                                ผูกเข้าเคสนี้
                              </button>
                              <Link className="btn tiny" to={`/cases?open=${a.case_id}`} state={{ fromCase: item.case_id }}>เปิดเคส</Link>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                  <div className="visit-summary">
                    <p className="muted">
                      {physioAddons === null
                        ? 'โหลดรายการแพ็กกายภาพเสริมไม่สำเร็จ — ปิดแล้วเปิดเคสนี้ใหม่'
                        : physioAddons.length === 0
                        ? 'ยังไม่มี — ลูกค้าซื้อคอร์สกายภาพเพิ่ม ระบบเปิดเป็นเคสกายภาพแยกให้ (ใบแจ้งหนี้ นัด และค่าจ้างแยกจาก Homecare)'
                        : 'นัดและค่าจ้างของแต่ละแพ็ก จัดการในเคสกายภาพของแพ็กนั้น · แพ็กที่ซื้อมาพร้อมเคสนี้เก็บเงินรวมในใบแจ้งหนี้ด้านล่าง'}
                    </p>
                    {!terminal && (
                      <Link className="btn" to={`/cases/new?addon_of=${item.case_id}`}>+ เพิ่มแพ็กกายภาพ</Link>
                    )}
                  </div>
                </ClampSection>
              )}

              {/* เรื่องเงินไม่อยู่ในหน้านี้แล้ว — ปล่อยค่าจ้าง/แบ่งส่วน/ดูงวด ทำที่แท็บ "ปล่อยค่าจ้าง"
                  ของหน้ารอบจ่าย ซึ่งเห็นทุกเคสพร้อมกัน ไม่ต้องเปิดทีละใบ
                  หน้าเคสเหลือไว้เรื่องงานล้วนๆ: ตารางกะ · รายงานอาการ · ใบแจ้งหนี้ของลูกค้า */}

              {/* บันทึกอาการรายครั้ง — ต่างจาก "อาการปัจจุบัน" ด้านบนที่เป็น snapshot ณ วันเปิดเคส

                  กางอยู่ในหน้าเลย ไม่ใช่ซ่อนหลังปุ่ม "ดูรายงาน" อีกชั้น — สิ่งที่คนเปิดเคสมาดูจริงๆ
                  คือ "ไปแล้วเจออะไรบ้าง" ไม่ใช่ "มีรายงานกี่ใบ" ซึ่งเป็นตัวเลขที่ตอบอะไรไม่ได้เลย
                  (ฝั่งพนักงานกางมาตั้งแต่แรกอยู่แล้ว ฝั่งจัดการเห็นน้อยกว่าคนที่เขียนรายงานเอง
                  ทั้งที่เป็นฝั่งที่ต้องตอบญาติและตรวจงาน)

                  inlineLimit: เคสที่ดูแลต่อเนื่องมีวันละ 2–4 ใบ กางทั้งคลังจะดันทุกอย่างตกจอ
                  ที่เกินไปดูได้ในคลังเต็ม (ปุ่มของ CaseReports เอง) — กติกาเดียวกับฝั่งพนักงาน */}
              <ClampSection title="รายงานอาการผู้รับบริการ">
                <div className="section-head">
                  {reportsFoldable ? (
                    <h3>
                      <button
                        type="button"
                        className="section-fold"
                        aria-expanded={!reportsHidden}
                        onClick={() => foldReports(!reportsHidden)}
                        title={reportsHidden ? 'แสดงรายงานล่าสุด' : 'พับเก็บรายการรายงาน'}
                      >
                        รายงานอาการผู้รับบริการ
                        <LineIcon name="chevron" className="fold-ico" />
                        {reportsHidden && <span className="fold-hint">พับไว้ · กดเพื่อแสดง</span>}
                      </button>
                    </h3>
                  ) : (
                    <h3>รายงานอาการผู้รับบริการ</h3>
                  )}
                  {/* สองทางที่ต่างกันจริงๆ: อ่านในระบบ (กางดูรายใบ แก้ไขได้ กรองตามเดือน/ที่ผิดปกติ)
                      กับใบกระดาษที่ส่งออกไปข้างนอก (ญาติขอดู แพทย์ขอประวัติ เก็บเข้าแฟ้มตอนปิดเคส)
                      ทางแรกต้องอยู่ตรงนี้ด้วยเสมอ ไม่ใช่โผล่เฉพาะตอนรายงานเยอะจนล้นออกนอกหน้า */}
                  <span className="head-actions">
                    {reports.total > 0 && (
                      <>
                        <button className="btn tiny" onClick={() => setReportsOpen(true)}>
                          <LineIcon name="eye" />ดูทั้งหมด ({reports.total})
                        </button>
                        <button className="btn tiny" disabled={printing} onClick={printReportForm} title="พิมพ์ / บันทึก PDF">
                          <LineIcon name="printer" />{printing ? 'กำลังเตรียม…' : 'พิมพ์ / PDF'}
                        </button>
                      </>
                    )}
                    <button className="btn tiny primary" onClick={() => setReportAddOpen(true)} title="ลงรายงานย้อนหลัง">
                      + ลงย้อนหลัง
                    </button>
                  </span>
                </div>
                <CaseReports
                  caseId={item.case_id}
                  caseInfo={item}
                  scope="admin"
                  allowAdd
                  adding={reportAddOpen}
                  onAddingChange={setReportAddOpen}
                  inlineLimit={REPORT_FOLD_AT}
                  compact
                  listHidden={reportsHidden}
                  archiveTitle={item.client_name}
                  onFormOpen={setReportFormOpen}
                  onChanged={() => load().catch(() => {})}
                />
                {/* ใบที่จะถูกพิมพ์ — ซ่อนอยู่บนจอ โผล่เฉพาะตอนสั่งพิมพ์ (ดู .report-doc ใน index.css) */}
                <CaseReportDoc caseItem={item} reports={printReports} />
              </ClampSection>

              {/* ญาติที่ดูผ่าน LINE ย้ายไปเป็นปุ่มบนแถบล่าง ข้างยกเลิกเคส → popup (FamilyAccessModal · ผู้ใช้ขอ 19 ธ.ค. 2569) */}

              {/* ออกใบแจ้งหนี้จากเคสนี้ — ระบบคัดลอกผู้จ่าย/ที่อยู่/ค่าจ้างไปให้เอง */}
              <ClampSection title="ใบแจ้งหนี้">
                <h3>ใบแจ้งหนี้</h3>
                {/* ไม่มีใบเหลืออยู่ (ใบถูกลบ หรือยกเลิกหมดแล้ว / เคสเก่าก่อนมีระบบออกอัตโนมัติ) — ออกใบได้ตรงนี้
                    ปุ่มโผล่เฉพาะตอนไม่มีใบที่ใช้งานอยู่เลย จึงกดพลาดจนได้ใบซ้ำไม่ได้
                    และ server ยังปฏิเสธใบร่างซ้ำให้อีกชั้น (ตอบรหัสใบเดิมกลับมา — เปิดใบนั้นให้แทน) */}
                {/* แพ็กกายภาพเสริมที่ซื้อมาพร้อมเคส Homecare — เก็บเงินเป็นบรรทัดในใบของเคส Homecare ไม่มีใบของตัวเอง */}
                {item.bill_with_parent && item.addon_of && (
                  <p className="muted">
                    แพ็กนี้เก็บเงินรวมในใบแจ้งหนี้ของ <Link className="link" to={`/cases?open=${item.addon_of}`} state={{ fromCase: item.case_id }}>เคส Homecare {caseCode(item.addon_of)}</Link>
                    {' '}(บรรทัด "กายภาพบำบัด") — มัดจำหักจากค่า Homecare · เปลี่ยนแพ็ก/ราคาที่เคสนี้ ใบร่างของ Homecare ตามให้เอง
                  </p>
                )}
                {!item.bill_with_parent && !invoices.some((v) => v.status !== 'cancelled') && item.status !== 'cancelled' && (
                  <div className="history-item">
                    <p className="muted">
                      {invoices.length === 0
                        ? 'ยังไม่มีใบแจ้งหนี้ของเคสนี้'
                        : 'ใบแจ้งหนี้ของเคสนี้ถูกยกเลิกหมดแล้ว'}
                    </p>
                    <div className="invoice-row-actions">
                      <button
                        className="btn tiny primary"
                        disabled={busy}
                        onClick={() =>
                          run(async () => {
                            try {
                              const created = await api.createInvoice({ case_id: item.case_id });
                              toast(`ออกใบ ${created.invoice_id} แล้ว — เลือกวิธีเก็บเงินต่อได้เลย`);
                              setOpenInvoiceId(created.invoice_id);
                            } catch (err) {
                              if (!err.details?.existing_invoice_id) throw err;
                              setOpenInvoiceId(err.details.existing_invoice_id);
                            }
                          })
                        }
                      >
                        ออกใบแจ้งหนี้
                      </button>
                    </div>
                  </div>
                )}
                {invoices.length > 0 && (
                  invoices.map((v) => (
                    <div className="history-item" key={v.invoice_id}>
                      <div>
                        <strong>{formatBaht(v.total)}</strong>
                        <p className="muted">
                          <span className="mono">{v.invoice_id}</span>
                          {' · '}ออกเมื่อ {formatDate(v.issue_date)}
                          {' · '}{INVOICE_STATUS_LABELS[v.status]}
                        </p>
                        {/* ข้อมูลในใบไม่ตรงกับเคสแล้ว (ค่าจ้าง และ/หรือ ชื่อผู้จ่าย) — เปิดใบเพื่อรีเฟรช/ออกใหม่ */}
                        {v.is_stale && v.status !== 'cancelled' && (
                          <p className="stale-tag">
                            <><LineIcon name="alert" className="text-ico" />{v.payer_stale
                              ? 'ผู้จ่ายในใบไม่ตรงกับเคส'
                              : v.fee_stale
                                ? v.plan_stale
                                  ? `มัดจำ + ส่วนที่เหลือ ไม่ตรงกับค่าบริการของเคส (${formatBaht(v.plan_case_fee)})`
                                  : `ไม่ตรงกับยอดของเคส (${formatBaht(v.case_fee)})`
                                : v.service_stale
                                  ? 'เคสเปลี่ยนแพ็คเกจหลังออกใบนี้'
                                  : `แพ็กกายภาพในใบถูกยกเลิกแล้ว — ยังไม่ได้ลดหนี้ (${formatBaht(v.cancelled_bundle_amount)})`}</>
                          </p>
                        )}
                      </div>
                      <div className="invoice-row-actions">
                        <button className="btn tiny" onClick={() => setOpenInvoiceId(v.invoice_id)}>
                          เปิดดู
                        </button>
                      </div>
                    </div>
                  ))
                )}
                {/* ค่าใช้จ่ายนอกแพ็คเกจที่เพิ่มหลังออกใบแพ็คเกจ — ไม่ยัดเข้าใบเดิม แอดมินกดออกเป็นใบใหม่เอง
                    โชว์เฉพาะตอนเคสมีใบที่ใช้งานอยู่แล้ว (ยังไม่มีใบเลย = อุปกรณ์ไปอยู่ในใบแพ็คเกจตอนออกตามปกติ) */}
                {extras?.items.length > 0 &&
                  invoices.some((v) => v.status !== 'cancelled') &&
                  item.status !== 'cancelled' && (
                    <div className="history-item">
                      <div>
                        <strong>ค่าใช้จ่ายเพิ่มเติมที่ยังไม่ได้ออกใบ · {formatBaht(extras.total)}</strong>
                        <ul className="muted">
                          {extras.items.map((a, i) => (
                            <li key={i}>
                              {addonLabel(a)}
                              {a.quantity !== 1 && ` × ${a.quantity}`} — {formatBaht(a.quantity * a.unit_price)}
                            </li>
                          ))}
                        </ul>
                      </div>
                      <div className="invoice-row-actions">
                        <button
                          className="btn tiny primary"
                          disabled={busy}
                          onClick={() =>
                            run(async () => {
                              const created = await api.createExtrasInvoice(item.case_id);
                              toast(`ออกใบค่าใช้จ่ายเพิ่มเติม ${created.invoice_id} แล้ว (ร่าง) — ตรวจแล้วกดออกใบได้เลย`);
                              setOpenInvoiceId(created.invoice_id);
                            })
                          }
                        >
                          ออกใบค่าใช้จ่ายเพิ่มเติม
                        </button>
                      </div>
                    </div>
                  )}
              </ClampSection>

              {/* ประวัติการทำรายการ — ใครทำอะไรกับเคสนี้บ้าง เก็บทีละครั้ง ไม่ใช่แค่เวลาล่าสุด
                  ย่อไว้เพราะเป็นข้อมูลที่เปิดดูเฉพาะตอนต้องไล่ย้อน ไม่ใช่ของที่ต้องเห็นทุกครั้ง */}
              <ClampSection title="ประวัติการทำรายการ">
                <h3>ประวัติการทำรายการ</h3>
                {events.length === 0 ? (
                  <p className="muted">ยังไม่มีประวัติ (เคสนี้เปิดก่อนระบบเริ่มบันทึก)</p>
                ) : (
                  <>
                    <ol className="event-log">
                      {(eventsOpen ? events : events.slice(0, 3)).map((ev) => (
                        <li key={ev.event_id}>
                          <span className="badge">{CASE_EVENT_LABELS[ev.event] ?? ev.event}</span>
                          <span className="event-detail">
                            {ev.detail}
                            <span className="cell-sub">
                              {stampText(ev.created_at)}
                              {' · '}{ev.actor_name ?? 'ไม่ทราบผู้ทำรายการ'}
                            </span>
                          </span>
                        </li>
                      ))}
                    </ol>
                    {events.length > 3 && (
                      <button className="btn tiny" onClick={() => setEventsOpen((v) => !v)}>
                        {eventsOpen ? 'ย่อ' : `ดูทั้งหมด (${events.length})`}
                      </button>
                    )}
                  </>
                )}
              </ClampSection>

              <ClampSection title="พนักงานที่รับเคส">
                <h3>พนักงานที่รับเคส{caseStaff.length > 0 && ` (${caseStaff.length})`}</h3>

                {/* ส่งนัดให้พาร์ทเนอร์แล้ว (11 ธ.ค. 2569) — บอกให้รู้ว่ามีคนดูแลอยู่ ไม่ใช่เคสที่ยังไม่มีใครรับ */}
                {item.partner_name && (
                  <p className="assignee-partner">
                    <span className="badge case-partner">ส่งให้พาร์ทเนอร์</span>
                    <strong>{item.partner_name}</strong>
                    <span className="muted"> — หัวหน้าบริษัทเลือกคนไปเอง · ดู/เปลี่ยนที่ตารางนัด</span>
                  </p>
                )}
                {caseStaff.length === 0 ? (
                  !item.partner_name && <p className="muted">ยังไม่มีพนักงานรับเคสนี้</p>
                ) : (
                  caseStaff.map((m) => (
                    <div className="assignee" key={m.employee_id}>
                      <div>
                        <strong>{m.name}{m.nickname ? ' (' + m.nickname + ')' : ''}</strong>
                        {coverText(item, m.position) && <span className="cover-tag">{coverText(item, m.position)}</span>}
                        <p className="muted">
                          <span className="mono">{m.employee_id}</span>
                          {' · '}{POSITION_LABELS[m.position]}
                          {m.phone && ` · ${formatPhone(m.phone)}`}
                        </p>
                        <p className="muted">เพิ่มเมื่อ {formatDate(m.added_at)}</p>
                      </div>
                      {!terminal && (
                        <button
                          className="btn danger-ghost"
                          disabled={busy}
                          onClick={() =>
                            run(() =>
                              m.is_anchor
                                ? api.unassignCase(item.case_id)
                                : api.removeCaseTeam(item.case_id, m.employee_id),
                            )
                          }
                        >
                          นำออก
                        </button>
                      )}
                    </div>
                  ))
                )}

                {!terminal && (
                  <div className="assign-form">
                    {/* แสดงเฉพาะตำแหน่งที่เคสต้องการ (กติกาเดียวกับหน้าเปิดเคส — ดู positionsForCase) */}
                    <StaffPicker
                      label="เลือกพนักงาน"
                      staff={shownStaff}
                      value={pick}
                      wantedPositions={wantedPositions}
                      coverPositions={coverPositions}
                      emptyText="ยังไม่มีพนักงานตำแหน่งที่ตรงกับเคสนี้"
                      onChange={setPick}
                    />
                    {/* ปุ่มเดียวเสมอ — คนแรกที่เพิ่มจะถูกใช้เป็นตัวอ้างของระบบให้เอง
                        (เส้น API ที่ยิงจึงต่างกัน แต่สำหรับคนใช้คือ "เพิ่มพนักงาน" เหมือนกันหมด) */}
                    <button
                      className="btn primary"
                      disabled={busy || !pick || alreadyInCase}
                      onClick={() =>
                        run(async () => {
                          if (item.assigned_to) return api.addCaseTeam(item.case_id, pick);
                          try {
                            return await api.assignCase(item.case_id, pick);
                          } catch (e) {
                            /* เซิร์ฟเวอร์ตีกลับเพราะเคสยังไม่มีที่อยู่/เบอร์ (Codex ข้อ 1 · 8 พ.ย. 2569)
                               ไม่ใช่ความผิดพลาดของระบบ แต่เป็นคำถามว่า "จะมอบหมายทั้งที่ยังไม่ครบไหม"
                               ถามแล้วส่งซ้ำพร้อม force — ไม่ขวางงานจริงที่ข้อมูลทยอยมาทีหลัง */
                            if (e.status !== 409 || !/ยังขาด/.test(e.message || '')) throw e;
                            const ok = await ask({
                              title: 'ข้อมูลเคสยังไม่ครบ — มอบหมายเลยไหม?',
                              detail: 'พนักงานอาจไปถึงบ้านหรือโทรหาญาติไม่ได้ ถ้ายังไม่มีข้อมูลเหล่านี้',
                              items: (e.fields ?? []).map((f) => f.message),
                              itemsTone: 'warn',
                              note: 'กรอกเพิ่มได้ทีหลังที่ "แก้ไขข้อมูล" ของเคส',
                              cancelLabel: 'กลับไปกรอกก่อน',
                              confirmLabel: 'มอบหมายเลย',
                            });
                            if (!ok) return undefined;
                            return api.assignCase(item.case_id, pick, true);
                          }
                        })
                      }
                    >
                      เพิ่มพนักงาน
                    </button>
                  </div>
                )}
                {!terminal && wantedPositions && (
                  <p className="muted assign-hint">
                    {matchingStaff.length > 0 || coverStaff.length > 0 ? (
                      <>
                        แสดง{wantedPositions.map((p) => POSITION_LABELS[p]).join('/')} ({matchingStaff.length} คน)
                        {coverStaff.length > 0 && <> และตำแหน่งสูงกว่าที่ไปแทนได้ ({coverStaff.length} คน) · ค่าจ้างคิดตามแพ็กเกจ</>}
                      </>
                    ) : (
                      <>ยังไม่มีพนักงานตำแหน่ง{wantedPositions.map((p) => POSITION_LABELS[p]).join('/')}ในระบบ — เพิ่มพนักงานตำแหน่งนี้ก่อนจึงจะจับคู่ได้</>
                    )}
                  </p>
                )}
              </ClampSection>

              <section className="modal-meta">
                <Field label="สร้างเมื่อ" value={formatDate(item.created_at)} />
                <Field label="แก้ไขล่าสุด" value={formatDate(item.updated_at)} />
              </section>
            </div>

            {/* ยืนยันยกเลิกเคส — อยู่เหนือแถบปุ่มเพื่อให้เห็นพร้อมกับปุ่มที่กดไป
                เหตุผลไม่บังคับ แต่เป็นสิ่งเดียวที่บอกได้ทีหลังว่าทำไมเคสนี้ถึงไม่ได้เกิดขึ้น */}
            {cancelOpen && (
              <div className="notice pay-form no-print cm-cancel">
                {/* ดีไซน์ v2: หัวกล่องยืนยัน — ไอคอน + ชื่อการกระทำ (ตรงกับปุ่มยืนยันด้านล่าง) */}
                <div className="cm-cancel-head">
                  <span className="cm-cancel-ico" aria-hidden="true"><LineIcon name="x-circle" /></span>
                  <h3>ยกเลิกเคส {caseCode(item.case_id)}</h3>
                </div>
                {/* บอกผลเรื่องเงินก่อนกด ไม่ใช่ให้ไปเจอตัวเลขที่ไม่เท่าเดิมในคิวปล่อยค่าจ้างทีหลัง
                    (ดร. 25 ต.ค. 2569 — เคสยกเลิก จ่ายตามกะที่ไปจริง กะที่ยังอยู่ไม่ต้องจ่าย) */}
                {seePay && visits.length > 0 && (
                  <p className="cell-sub">
                    กะที่ยังไม่ได้ไปจะถูกยกเลิกและไม่ถูกนับเป็นค่าจ้าง — ระบบจะเสนอยอดตามกะที่ไปจริง{' '}
                    {visits.filter((v) => v.check_in_at && v.status !== 'cancelled').length} จาก {visits.length} กะ
                    {' '}(ผู้จัดการพิมพ์ยอดเองได้ตอนปล่อยค่าจ้าง)
                  </p>
                )}
                <ReasonPicker
                  domain="cancel_case"
                  label="เหตุผลที่ยกเลิก"
                  required={hasCancelReasons}
                  value={cancelReasonId}
                  onChange={setCancelReasonId}
                  autoFocus
                />
                <label>
                  รายละเอียดเพิ่มเติม (ไม่บังคับ)
                  <input
                    placeholder="เช่น แอดมิทที่ รพ. · ญาติขอหยุดถึงสิ้นเดือน"
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                    onKeyDown={(e) => {
                      // Enter = ยืนยัน · Esc ให้ตัวจัดการรวมด้านบนพับฟอร์มนี้
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        if (!(hasCancelReasons && !cancelReasonId)) cancelCase();
                      }
                    }}
                  />
                </label>
                <div className="pay-form-actions">
                  <button className="btn" disabled={busy} onClick={() => setCancelOpen(false)}>
                    ไม่ยกเลิกแล้ว
                  </button>
                  <button className="btn danger" disabled={busy || (hasCancelReasons && !cancelReasonId)} onClick={cancelCase}>
                    ยืนยันยกเลิก {caseCode(item.case_id)}
                  </button>
                </div>
              </div>
            )}

            <footer className="modal-foot">
              <Link className="btn" to={`/cases/${item.case_id}/edit`}>แก้ไขข้อมูล</Link>

              {/* ลูกค้าใช้บริการต่อ — เปิดเคสรอบใหม่ที่คัดลอกจากเคสนี้ (ต่อได้ครั้งเดียว ยกเลิกแล้วต่อไม่ได้) */}
              {status !== 'cancelled' && !item.renewed_to && (
                <Link className="btn" to={`/cases/new?renew=${item.case_id}`}>ต่อเคส</Link>
              )}

              {/* แอดมินกดส่งเตือนนัดทาง LINE เอง (พนักงาน + ญาติ) — กะถัดไปที่ยังไม่ถึง/ยังไม่เช็คอิน */}
              {!terminal && nextVisit && (
                <button
                  className="btn"
                  disabled={busy}
                  title={`ส่งข้อความเตือนนัด ${nextVisit.visit_date}${nextVisit.planned_start ? ` ${nextVisit.planned_start}` : ''} ทาง LINE ถึงพนักงานและญาติ`}
                  onClick={remindNext}
                >
                  ส่งเตือน
                </button>
              )}

              {/* เคสจบแล้ว (ปิด/ยกเลิก) — เหลือแค่เปิดใหม่ */}
              {terminal && (
                <button
                  className="btn primary"
                  disabled={busy}
                  onClick={() => run(() => api.reopenCase(item.case_id))}
                >
                  เปิดเคสใหม่
                </button>
              )}

              {/* เคสที่ยังทำงานอยู่ — ยกเลิกได้เสมอ (กดแล้วกางฟอร์มยืนยันด้านบน ไม่ยิงทันที) */}
              {!terminal && (
                <button
                  className="btn danger-ghost"
                  disabled={busy || cancelOpen}
                  onClick={() => setCancelOpen(true)}
                >
                  ยกเลิกเคส
                </button>
              )}

              {/* ญาติดูสรุปการดูแลผ่าน LINE OA Kin HomeCare — เชิญได้เท่านั้น (ดร. 22 ต.ค. 2569)
                  เดิมเป็นการ์ดกลางหน้าเคส ย้ายมาเป็นปุ่มชิดซ้ายถัดจากยกเลิกเคส (ผู้ใช้ขอ 19 ธ.ค. 2569) */}
              {/* ปุ่มเป็นโลโก้ LINE อย่างเดียว (ผู้ใช้ขอ 19 ธ.ค. 2569) — ชื่อเต็มอยู่ที่ aria-label / title */}
              <button
                className="btn cm-family-btn"
                onClick={() => setFamilyOpen(true)}
                aria-label="ญาติที่ดูผ่าน LINE"
                title="ญาติที่ดูผ่าน LINE"
              >
                <svg className="line-logo" viewBox="0 0 24 24" aria-hidden="true">
                  <rect width="24" height="24" rx="5.5" fill="#06C755" />
                  <path fill="#fff" d="M12 4.6c-4.7 0-8.5 3.06-8.5 6.84 0 3.39 3.01 6.23 7.07 6.77.28.06.65.18.75.42.08.21.05.55.03.77l-.12.72c-.04.21-.17.84.74.46.9-.38 4.88-2.87 6.66-4.92 1.23-1.35 1.87-2.72 1.87-4.22C20.5 7.66 16.7 4.6 12 4.6z" />
                  <text x="12" y="13.1" textAnchor="middle" fontFamily="Arial, Helvetica, sans-serif" fontWeight="700" fontSize="4.6" fill="#06C755">LINE</text>
                </svg>
              </button>

              {/* ไม่มีปุ่ม "เริ่มให้บริการ" แล้ว — สถานะเปลี่ยนเองตามวันเริ่ม/วันสิ้นสุด (ดู caseStage ใน labels.js)
                  กะแรกที่เช็คอินยังดันเคสเป็น in_progress ให้เองเหมือนเดิม */}

              {/* กำลัง/พร้อมให้บริการ — ปิดเคสได้ (จบตามปกติ) */}
              {(status === 'assigned' || status === 'in_progress') && (
                <button
                  className={`btn ${caseStage(item).key === 'awaiting_close' ? 'primary' : ''}`}
                  disabled={busy}
                  onClick={confirmClose}
                >
                  ปิดเคส
                </button>
              )}
            </footer>

            {chargeMode && item && (
              <CaseChargeModal
                item={item}
                mode={chargeMode}
                onClose={() => setChargeMode(null)}
                onSaved={(msg) => {
                  setChargeMode(null);
                  toast(msg);
                  run(() => Promise.resolve()); // โหลดเคสใหม่ (VN ที่เพิ่งออก · ยอดใบแจ้งหนี้) + บอกหน้ารายการให้รีเฟรช
                }}
              />
            )}

            {familyOpen && (
              <FamilyAccessModal
                caseItem={item}
                disabled={item.status === 'cancelled'}
                onClose={() => setFamilyOpen(false)}
              />
            )}

            {/* popup ย่อยของการลงวันนัด — ปิดแล้วดึงข้อมูลใหม่ ตัวเลขสรุปบนปุ่มจะได้ตรง */}
            {visitsOpen && (
              <CaseVisitsModal
                caseItem={item}
                readOnly={terminal}
                mode={isPhysio ? 'appointment' : 'shift'}
                initialPartnerId={visitPartnerId}
                onClose={() => {
                  setVisitsOpen(false);
                  setVisitPartnerId(null);
                  load().catch(() => {});
                }}
              />
            )}

            {/* ตารางรายงานทั้งหมด — ตัวเดียวกับที่ CaseReports เปิดเองตอนรายงานล้นหน้า
                ปิดแล้วดึงเคสใหม่ เพราะแก้/ลบรายงานจากในนั้นได้ จำนวนบนปุ่มต้องตรง */}
            {reportsOpen && (
              <ReportArchiveModal
                caseId={item.case_id}
                caseInfo={item}
                title={item.client_name}
                scope="admin"
                onClose={() => {
                  setReportsOpen(false);
                  load().catch(() => {});
                }}
              />
            )}

            {openInvoiceId && (
              <InvoiceModal
                invoiceId={openInvoiceId}
                onChanged={() => load().catch(() => {})}
                onReissued={(newId) => setOpenInvoiceId(newId)}  /* ออกใบใหม่แล้วสลับไปดูใบใหม่ทันที */
                onClose={() => {
                  setOpenInvoiceId(null);
                  load().catch(() => {});
                }}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
