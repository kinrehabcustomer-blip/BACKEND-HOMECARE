import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { useToast } from '../toast.jsx';
import MapPicker from '../components/MapPicker.jsx';
import {
  POSITION_LABELS, GENDER_LABELS, SERVICE_KIND_LABELS, ENGLISH_SURCHARGE, CASE_STATUS_LABELS, INVOICE_STATUS_LABELS,
  formatBaht, ageFromBirthDate, positionsForCase, coverPositionsForCase, coverText, todayTH, serviceKindOf,
} from '../labels.js';
import LineIcon from '../components/LineIcon.jsx';
import StaffPicker from '../components/StaffPicker.jsx';
import PatientCodeInput from '../components/PatientCodeInput.jsx';
import { isPatientCode, caseCode } from '../lib/patientCode.js';
import { PROCEDURE, isProcedure } from '../lib/addons.js';
import { nextRoundDates, endDateFor, carriesOver, shiftPatterns, countDaysInRange, packQty, packUnit, scaleByQty } from '../lib/caseRounds.js';
import { useCan, useCanSeeStaffPay } from '../auth.jsx';
import PartnerLogo from '../components/PartnerLogo.jsx';
import { useScrollLock } from '../lib/scrollLock.js';
import { formatPhone, formatPhoneInput } from '../lib/phone.js';
import SearchSelect from '../components/SearchSelect.jsx';
import ProcedureNameInput from '../components/ProcedureNameInput.jsx';
import { categoryItemNames, equipmentPrice, useCategories } from '../lib/categories.js';
import { useConfirm, LEAVE_UNSAVED } from '../components/ConfirmDialog.jsx';
import DateInput from '../components/DateInput.jsx';

const TIERS = ['CG', 'NA', 'PN', 'RN'];
const CATEGORY_LABELS = { daily: 'รายวัน', weekly: 'รายสัปดาห์', monthly: 'รายเดือน' };
const WEEKDAYS = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];

const BLANK = {
  customer_id: '',
  patient_id: '',
  service_kind: '',
  pkg_format_id: '', pkg_grade_id: '', pkg_staff_tier: '', // [Homecare]
  pkg_english: false, // [Homecare/กายภาพ] พนักงานสื่อสารภาษาอังกฤษ — บวกค่าภาษาเข้า fee
  physio_package_id: '', // [กายภาพ]
  /* จำนวนแพ็กที่ลูกค้าซื้อ (17 พ.ย. 2569) — รายเดือน × 2 = สองเดือน · แพ็กกายภาพ × 2 = จำนวนครั้ง/อายุสองเท่า
     ค่าบริการ/ค่าจ้างในช่องด้านล่างคูณจำนวนแล้ว · server คูณเพดานวัน/ครั้งที่ลงนัดได้ให้เอง */
  pkg_quantity: '1',

  /* เคสที่เริ่มก่อนเข้าระบบ (ย้ายเข้ากลางทาง · 19 พ.ย. 2569) — ยอดยกมาจากก่อนมีในระบบ
     prepay_mode เป็นของฟอร์มเท่านั้น (ชำระครบ/บางส่วน/ยังไม่ชำระ) ตัดออกก่อนส่ง — server เก็บแค่ carried_paid */
  joined_midway: false, carried_used: '', carried_paid: '', carried_staff_paid: '', prepay_mode: 'none',

  // ตัวตนผู้รับบริการ (มาจากแฟ้ม patient / หรือกรอกเพื่อสร้างแฟ้มใหม่) — client_name/gender/age/medical_history คัดลอกเป็น snapshot ในเคส
  client_name: '', patient_gender: '', patient_age: '', medical_history: '',
  // เฉพาะตอนสร้างผู้รับบริการใหม่ — เก็บที่แฟ้มผู้รับบริการ ไม่ใช่คอลัมน์ของเคส (ถูกตัดออกก่อนบันทึกเคส)
  weight_kg: '', height_cm: '', allergies: '', food_allergies: '',

  // การประเมิน/อาการครั้งนี้ (ข้อมูลของเคส เปลี่ยนได้ทุกรอบ)
  current_symptoms: '', medical_devices: '', care_goal: '',

  // รายละเอียดการใช้บริการ
  service_start_preference: '', address: '', client_phone: '', nurse_call_preference: '',

  // พิกัดสถานที่ดูแล (geofence เช็คอิน)
  geo_lat: '', geo_lng: '', geofence_radius_m: '',

  // fee = ค่าบริการที่ลูกค้าจ่าย · staff_pay = ค่าจ้างที่พนักงานได้เมื่อปิดเคส (คนละตัวเลข)
  start_date: '', end_date: '', fee: '', staff_pay: '', note: '',
  // อุปกรณ์เสริมที่คิดเงินเพิ่ม [{ name, kind, quantity, unit_price }] — บวกเข้ายอดใบแจ้งหนี้ ไม่รวมในค่าบริการ
  addons: [],
  // หัตถการเพิ่มเติม [{ name, unit_price, vn }] — ส่งไปรวมใน addons (kind 'procedure') แต่ละรายการได้ VN แยก
  procedures: [],
  // รหัสผู้รับบริการ (KN…) ของแฟ้มที่จะสร้างใหม่ — ไม่ใช่คอลัมน์ของเคส (ถูกตัดออกก่อนบันทึกเคส)
  patient_code: '',
  assigned_to: '',
};

/* ชื่อแทนของเคสที่เปิดโดยรู้แค่ผู้ว่าจ้าง — ต้องตรงกับ PATIENT_PENDING ใน server/src/cases/schema.js
   โหลดเคสมาแก้แล้วแปลงกลับเป็นช่องว่าง ให้กรอกชื่อจริงทับได้เลย ไม่ต้องลบคำนี้ออกเอง */
const PATIENT_PENDING = 'ยังไม่ระบุผู้รับบริการ';

/* ช่องที่แพ็กกายภาพเสริม (?addon_of=) คัดลอกจากเคส Homecare — ตัวตน ผู้ว่าจ้าง ที่อยู่ พิกัด และอาการ
   เป้าหมายการดูแล (care_goal) ไม่คัดลอก: เป้าหมายของคอร์สกายภาพคนละเรื่องกับการดูแลประจำวัน */
const ADDON_COPY = [
  'customer_id', 'patient_id', 'client_name', 'patient_gender', 'patient_age', 'medical_history',
  'current_symptoms', 'medical_devices',
  'address', 'client_phone', 'nurse_call_preference', 'geo_lat', 'geo_lng', 'geofence_radius_m',
];

const BLANK_ADDON = { name: '', kind: 'rent', quantity: '1', unit_price: '' };
const BLANK_PROCEDURE = { name: '', unit_price: '', vn: null };

/** ยอดของบรรทัด — ปัดสองตำแหน่งแบบเดียวกับ server/src/lib/addons.js ตัวเลขบนฟอร์มจะได้ตรงกับใบ */
// จำนวนว่าง = 1 เหมือน addonsPayload ข้างล่าง (ที่ส่งไป server) — เดิมหน้าจอนับเป็น 0 แต่ใบเก็บ 1 ชิ้น (ตรวจ 13 พ.ย. 2569)
const addonAmount = (a) =>
  Math.round(Number(a.quantity === '' || a.quantity == null ? 1 : a.quantity) * Number(a.unit_price || 0) * 100) / 100;
const addonsTotal = (list) => Math.round(list.reduce((s, a) => s + addonAmount(a), 0) * 100) / 100;

/** แถวที่ยังไม่กรอกอะไรเลยถือว่าไม่มี (กดเพิ่มแล้วไม่ใช้) — แถวที่กรอกครึ่งๆ ส่งไปให้ server ทักเป็นรายช่อง */
const addonsPayload = (list) =>
  list
    .filter((a) => String(a.name).trim() !== '' || String(a.unit_price) !== '')
    .map((a) => ({
      name: String(a.name).trim(),
      // เช่าคงรูปเดิม { name, quantity, unit_price } — เติมคีย์ให้ทุกบรรทัดแล้วใบเก่าทั้งระบบจะขึ้นป้าย "แพ็คเกจไม่ตรง"
      ...(a.kind === 'sale' ? { kind: 'sale' } : {}),
      quantity: Number(a.quantity === '' ? 1 : a.quantity),
      unit_price: Number(a.unit_price === '' ? 0 : a.unit_price),
    }));

/** หัตถการ → รายการ addons แบบ kind 'procedure' (ส่ง vn เดิมกลับไป server จะคงเลขเดิมให้) */
const proceduresPayload = (list) =>
  list
    .filter((p) => String(p.name).trim() !== '' || String(p.unit_price) !== '')
    .map((p) => ({
      kind: PROCEDURE,
      name: String(p.name).trim(),
      quantity: 1,
      unit_price: Number(p.unit_price === '' ? 0 : p.unit_price),
      vn: p.vn ?? null,
    }));

/** แยก addons ของเคสเป็นสองช่องของฟอร์ม — keepVn = false ตอนต่อเคส (รอบใหม่ได้ VN ใหม่) */
const splitAddons = (addons, { keepVn = true } = {}) => ({
  addons: (addons ?? []).filter((a) => !isProcedure(a)).map((a) => ({
    name: a.name, kind: a.kind === 'sale' ? 'sale' : 'rent', quantity: String(a.quantity), unit_price: String(a.unit_price),
  })),
  procedures: (addons ?? []).filter(isProcedure).map((a) => ({
    name: a.name, unit_price: String(a.unit_price), vn: keepVn ? a.vn ?? null : null,
  })),
});

/* ตัวเลือกที่ระบุแพ็คเกจ/เรทจริง — ไม่รวม service_kind เพราะเคสเก่าที่ยังว่างถูกเดาให้ตอนโหลด
   (ต้องตรงกับ SERVICE_ID_FIELDS ใน server/src/cases/repo.js) */
const SERVICE_ID_FIELDS = ['physio_package_id', 'pkg_format_id', 'pkg_grade_id', 'pkg_staff_tier'];
const TERMINAL_STATUSES = ['closed', 'cancelled'];

// ช่องตัวเลขต้องส่งเป็น number ไม่ใช่ string ไม่งั้น zod ปฏิเสธ
const NUMERIC = ['fee', 'staff_pay', 'patient_age', 'weight_kg', 'height_cm', 'pkg_format_id', 'pkg_grade_id',
  'physio_package_id', 'pkg_quantity', 'geo_lat', 'geo_lng', 'geofence_radius_m',
  'carried_used', 'carried_paid', 'carried_staff_paid'];

/** ยอดยกมาว่างทั้งชุด — ต่อเคส (รอบใหม่ไม่ใช่เคสกลางทาง) และตอนเอาติ๊ก "เริ่มก่อนเข้าระบบ" ออก */
const CARRY_BLANK = { joined_midway: false, carried_used: '', carried_paid: '', carried_staff_paid: '', prepay_mode: 'none' };

/** ยอดยกมาของเคสที่โหลดมาแก้ → ค่าในฟอร์ม (0 ของเคสปกติเป็นช่องว่าง · เดาวิธีชำระจากยอดเทียบราคา) */
function carryFromCase(c) {
  if (!c.joined_midway) return CARRY_BLANK;
  const paid = Number(c.carried_paid ?? 0);
  const price = c.service_customer_price_snapshot ?? c.fee;
  const text = (v) => (Number(v ?? 0) > 0 ? String(v) : '');
  return {
    joined_midway: true,
    carried_used: text(c.carried_used),
    carried_paid: text(c.carried_paid),
    carried_staff_paid: text(c.carried_staff_paid),
    prepay_mode: paid <= 0 ? 'none' : price != null && paid >= Number(price) ? 'full' : 'partial',
  };
}

/** ราคา/ค่าจ้างต่อแพ็ก × จำนวนแพ็ก — ปัดสตางค์แบบเดียวกับ server */
const timesQty = (v, qty) => Math.round(Number(v) * qty * 100) / 100;

/** ช่องว่างต้องส่งเป็น null ไม่ใช่ "" */
const toPayload = (form) =>
  Object.fromEntries(
    Object.entries(form).map(([k, v]) => {
      if (v === '') return [k, null];
      if (NUMERIC.includes(k)) return [k, Number(v)];
      return [k, v];
    }),
  );

const shownAge = (p) => {
  const a = p.age ?? ageFromBirthDate(p.birth_date);
  return a != null ? `${a} ปี` : null;
};

/* บริษัทอยู่ฝั่งงานนี้ไหม (partners.service_kind · 26 พ.ย. 2569) — Homecare หรือกายภาพบำบัด อย่างใดอย่างหนึ่ง */
const partnerServes = (p, kind) => !kind || (p.service_kind ?? 'homecare') === kind;

export default function CaseFormPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const ask = useConfirm();
  const toast = useToast();
  const isEdit = Boolean(id);

  const [searchParams] = useSearchParams();
  const [form, setForm] = useState(BLANK);
  const [staff, setStaff] = useState([]);
  /* พนักงานคนที่ 2 เป็นต้นไป (ทีมดูแลเคส) — คนแรกอยู่ที่ form.assigned_to เป็นผู้รับผิดชอบหลัก
     กติกาเดียวกับปุ่ม "เพิ่มพนักงาน" ในป๊อปอัปเคส: คนแรกที่เลือกคือตัวอ้างของระบบ คนถัดไปเข้าทีม
     ทีมถูกเพิ่มหลังเปิดเคสสำเร็จ (POST /cases/:id/team ทีละคน) — server ไม่ได้รับทีมมากับการสร้างเคส */
  const [team, setTeam] = useState([]);
  const [matrix, setMatrix] = useState(null);
  const [physio, setPhysio] = useState([]);
  const [error, setError] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});
  const [saving, setSaving] = useState(false);
  // เปิดดูพนักงานทุกตำแหน่ง แทนที่จะเห็นเฉพาะระดับที่เคสนี้ต้องการ
  const formEl = useRef(null);

  /* โหมดแก้ไข: เคสตามที่โหลดมา (ไว้เทียบว่าเปลี่ยนบริการไหม) + ใบแจ้งหนี้ของเคส (ไว้บอกว่าจะกระทบใบไหน)
     แยกจาก initial ด้านล่าง เพราะ initial ถูกตั้งใหม่ตอนกดบันทึก ส่วนอันนี้ต้องเป็นของเดิมจริงเสมอ */
  const [original, setOriginal] = useState(null);
  const [caseInvoices, setCaseInvoices] = useState([]);
  // กล่องยืนยันก่อนบันทึกการเปลี่ยนแพ็คเกจ
  const [confirmingService, setConfirmingService] = useState(false);
  useScrollLock(confirmingService);

  // ค่าตั้งต้นไว้เทียบว่าผู้ใช้แก้อะไรไปแล้วบ้าง (ใช้เตือนก่อนออกจากหน้า)
  const initial = useRef(JSON.stringify(BLANK));
  // ตั้งพิกัดสถานที่ดูแล: พิมพ์ชื่อสถานที่เพื่อค้นหา หรือวางลิงก์ Google Maps ก็ได้ (ช่องเดียวกัน)
  const [locQuery, setLocQuery] = useState('');
  const [finding, setFinding] = useState(false);
  const [locError, setLocError] = useState(null);
  const [candidates, setCandidates] = useState([]);   // ผลค้นหาให้เลือก (กรณีพิมพ์ชื่อ)
  const [resolvedAddress, setResolvedAddress] = useState(null);

  // ค่าจ้าง/ส่วนต่าง = เฉพาะผู้จัดการ — คนอื่นเปิดเคสได้ครบ แค่ไม่เห็นและไม่ตั้งตัวเลขฝั่งต้นทุน
  const seePay = useCanSeeStaffPay();

  // ค้นหา/เลือกผู้รับการดูแล (patient) เป็นหลัก
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState([]);
  const [pickedPatient, setPickedPatient] = useState(null);
  /* ผู้ว่าจ้างเป็นอะไรกับผู้รับบริการ — เก็บที่แฟ้มผู้รับบริการ (employer_relation) ไม่ใช่ที่เคส จึงแยกจาก form
     relationSaved = ค่าในแฟ้มตอนนี้ — แก้แล้วค่อยบันทึกกลับแฟ้มหลังบันทึกเคส */
  const [relation, setRelation] = useState('');
  const relationSaved = useRef('');
  const loadRelation = (p) => {
    setRelation(p?.employer_relation ?? '');
    relationSaved.current = p?.employer_relation ?? '';
  };
  // ผู้รับการดูแลที่อยู่ใต้ผู้ว่าจ้างที่เลือกไว้ — เสนอให้เลือกเลยโดยไม่ต้องพิมพ์ค้นหา
  const [ownPatients, setOwnPatients] = useState([]);

  // ผู้ว่าจ้าง (customer) — เลือกได้ไม่บังคับ; ถ้าเลือกผู้รับบริการที่ผูกลูกค้าไว้แล้วจะมาเอง
  const [payer, setPayer] = useState(null);
  const [payerQuery, setPayerQuery] = useState('');
  const [payerMatches, setPayerMatches] = useState([]);
  // ผู้ว่าจ้างรายใหม่ที่ยังไม่มีในระบบ { name, phone } — บันทึกเข้าตารางลูกค้าตอนกดบันทึกเคส
  // (ไม่สร้างทันทีที่กดเพิ่ม เพราะถ้าเปลี่ยนใจไม่เปิดเคส จะเหลือลูกค้าค้างในระบบโดยไม่มีใครรู้)
  const [payerPhone, setPayerPhone] = useState('');
  /* พิมพ์ชื่อผู้ว่าจ้างแล้วไม่ได้เลือกจากรายการที่มีอยู่ = ผู้ว่าจ้างรายใหม่ (ไม่ต้องกดปุ่มเพิ่มก่อน)
     คิดจากช่องที่กรอกอยู่ตรงๆ ไม่เก็บเป็น state แยก — ช่องกับสิ่งที่จะบันทึกจึงไม่มีทางไม่ตรงกัน */
  const newPayer = !form.customer_id && payerQuery.trim() ? { name: payerQuery, phone: payerPhone } : null;

  /* ข้อมูลประกอบของฟอร์ม — โหลดล้มแล้วต้องบอก ไม่ใช่กลืนเงียบ (ตรวจรอบ 20)
     เดิมทั้งสามเส้นเป็น .catch(() => {}) · API ล่มแล้วผู้จัดการเห็นช่อง "รูปแบบบริการ" เหลือ
     "— ไม่ระบุ —" ช่อง "ระดับพนักงาน" กดไม่ได้ และ "พนักงานที่รับเคส" ว่างเปล่า
     โดยไม่มีอะไรบอกว่าระบบขัดข้อง — แยกไม่ออกว่า "ไม่มีข้อมูล" หรือ "โหลดไม่สำเร็จ"
     แล้วอาจเปิดเคสทั้งที่ยังไม่มีบริการและคนรับผิดชอบ */
  const [loadFailed, setLoadFailed] = useState([]);
  useEffect(() => {
    const load = (label, run, set) =>
      run().then(set).catch(() => setLoadFailed((prev) => (prev.includes(label) ? prev : [...prev, label])));

    load('พนักงานที่รับเคสได้', api.assignableEmployees, setStaff);
    // ตารางเรททั้งหมด (เกรด + รูปแบบ + ราคา) — ใช้ให้เลือกเรทตอนเปิดเคส
    load('รูปแบบบริการและเรท Homecare', api.packageMatrix, setMatrix);
    // แพ็คเกจกายภาพบำบัด (เหมาจำนวนครั้ง) — อีกสายที่เลือกได้แทน Homecare
    load('แพ็คเกจกายภาพบำบัด', api.listPhysioPackages, setPhysio);
  }, []);

  // ค่าที่เลือกอยู่ (แปลงเป็น number เพื่อเทียบกับ id ในตาราง)
  const selFormatId = form.pkg_format_id === '' ? null : Number(form.pkg_format_id);
  const selGradeId = form.pkg_grade_id === '' ? null : Number(form.pkg_grade_id);
  const selectedFormat = matrix?.formats.find((f) => f.format_id === selFormatId) ?? null;
  const needGrade = selectedFormat?.graded ?? false;

  const lookupRate = (formatId, gradeId, tier) =>
    matrix?.rates.find(
      (r) => r.format_id === formatId && (r.grade_id ?? null) === (gradeId ?? null) && r.staff_tier === tier,
    ) ?? null;

  const effectiveGrade = needGrade ? selGradeId : null;
  // ค่าภาษาของรูปแบบที่เลือก — 0 = หมวดนี้ไม่มีตัวเลือกค่าภาษา (รายสัปดาห์)
  const englishFee = ENGLISH_SURCHARGE[selectedFormat?.category] ?? 0;
  const currentRate =
    selectedFormat && form.pkg_staff_tier && (!needGrade || selGradeId)
      ? lookupRate(selectedFormat.format_id, effectiveGrade, form.pkg_staff_tier)
      : null;

  /* ---------- รายชื่อพนักงานที่เข้ากับบริการที่เลือกไว้ ----------
     เลือกระดับ "RN" ไว้แล้วยังต้องไล่หาพยาบาลเองในรายชื่อทั้งบริษัทไม่มีเหตุผล
     — กรองให้เหลือเฉพาะตำแหน่งที่ตรงกับระดับ (สายกายภาพ = นักกายภาพบำบัด)

     แสดงเฉพาะตำแหน่งที่ตรงเท่านั้น (ผู้ใช้ขอ 2026-10-16 — เดิมมีปุ่ม "ดูทุกตำแหน่ง" และถอยไปแสดงทุกคน)
       · ยังไม่เลือกบริการ = ยังไม่รู้ว่าต้องการใคร → แสดงพนักงาน front ทุกคน
       · ไม่มีใครตรง = dropdown ว่าง พร้อมบอกว่าขาดตำแหน่งไหน
       · คนที่เลือกไว้แล้วยังอยู่ในรายการเสมอ แม้จะเปลี่ยนระดับทีหลังจนไม่ตรง (ติดป้ายบอกว่าไม่ตรงระดับ) */
  const wantedPositions = positionsForCase(form);
  /* เลือกได้เฉพาะสายดูแล/สายบำบัด (server ส่ง can_take_cases มา และกันซ้ำตอนบันทึก)
     staff ยังเก็บทุกคนไว้ — เคสเก่าที่ผู้รับผิดชอบเป็นสายสำนักงานยังต้องโชว์ชื่อเดิมได้ */
  const fieldStaff = staff.filter((e) => e.can_take_cases);
  const matchingStaff = wantedPositions ? fieldStaff.filter((e) => wantedPositions.includes(e.position)) : fieldStaff;
  /* ตำแหน่งสูงกว่าแพ็กเกจไปแทนได้ (19 ธ.ค. 2569 · เช่นซื้อ NA ส่ง PN/RN) — กลุ่มที่สองใน StaffPicker
     ตำแหน่งที่ต่ำกว่ายังไม่โชว์ · ไม่มีปุ่มดูทุกตำแหน่ง และไม่ถอยไปแสดงทุกคนเมื่อไม่มีใครตรง */
  const coverPositions = coverPositionsForCase(form);
  const coverStaff = coverPositions ? fieldStaff.filter((e) => coverPositions.includes(e.position)) : [];
  const baseStaff = [...matchingStaff, ...coverStaff];
  const shownStaff =
    form.assigned_to && !baseStaff.some((e) => e.employee_id === form.assigned_to)
      ? [...baseStaff, ...staff.filter((e) => e.employee_id === form.assigned_to)]
      : baseStaff;
  // คนที่เลือกไว้แล้ว (หลัก + ทีม) ตามลำดับที่เลือก · ตัวเลือกที่เหลือไม่รวมคนที่อยู่ในเคสแล้ว
  const pickedStaff = [form.assigned_to, ...team].filter(Boolean);
  const pickableStaff = shownStaff.filter((e) => !pickedStaff.includes(e.employee_id));
  const staffById = (id) => staff.find((e) => e.employee_id === id);

  function addStaff(id) {
    if (!id || pickedStaff.includes(id)) return;
    setSendPartner(null); // เลือกพนักงานแล้ว = ไม่ส่งพาร์ทเนอร์
    if (!form.assigned_to) {
      setForm((prev) => ({ ...prev, assigned_to: id }));
      setFieldErrors((prev) => (prev.assigned_to ? { ...prev, assigned_to: undefined } : prev));
    } else {
      setTeam((prev) => [...prev, id]);
    }
  }

  /* ส่งให้พาร์ทเนอร์ (ผู้ใช้ขอ 26 พ.ย. 2569) — งานพาร์ทเนอร์ส่งเป็นรายกะ ตอนเปิดเคสยังไม่มีกะ
     จึงจำบริษัทไว้ แล้วหลังเปิดเคสพาไปตารางลงนัดของเคสนั้นโดยเลือกบริษัทไว้ให้แล้ว (เลือกวัน/เวลาแล้วกดลงนัดเอง)
     เลือกบริษัท = เคสไม่มีผู้รับผิดชอบ (หัวหน้าบริษัทเลือกคนไปทีละกะ) จึงล้างพนักงานที่เลือกไว้ · บริษัทที่เปิดใช้และมีหัวหน้าเท่านั้น */
  const canSendPartner = useCan('office');
  const [partnerOptions, setPartnerOptions] = useState([]);
  const [sendPartner, setSendPartner] = useState(null);
  /* เฉพาะบริษัทฝั่งเดียวกับประเภทบริการของเคส (ผู้ใช้ขอ 26 พ.ย. 2569) — ยังไม่เลือกประเภท = ยังไม่แสดงบริษัท
     เปลี่ยนประเภทจนบริษัทที่เลือกไว้อยู่คนละฝั่ง = ไม่ส่ง (sendTo เป็น null เอง) */
  const caseKind = form.service_kind || null;
  const partnerChoices = caseKind ? partnerOptions.filter((p) => partnerServes(p, caseKind)) : [];
  const sendTo = sendPartner && partnerChoices.some((p) => p.partner_id === sendPartner.partner_id) ? sendPartner : null;
  useEffect(() => {
    if (isEdit || !canSendPartner) return undefined;
    let off = false;
    api.partners()
      .then((rows) => !off && setPartnerOptions(rows.filter((p) => p.status === 'active' && p.leads > 0)))
      .catch(() => {});
    return () => { off = true; };
  }, [isEdit, canSendPartner]);
  function pickPartner(p) {
    if (sendPartner?.partner_id === p.partner_id) { setSendPartner(null); return; }
    setSendPartner(p);
    setForm((prev) => ({ ...prev, assigned_to: '' }));
    setTeam([]);
  }

  /** นำออก — ถ้าเป็นคนหลัก ให้คนถัดไปในทีมขึ้นเป็นหลักแทน (เหมือน unassign ฝั่ง server) */
  function removeStaff(id) {
    if (id === form.assigned_to) {
      const [next = '', ...rest] = team;
      setForm((prev) => ({ ...prev, assigned_to: next }));
      setTeam(rest);
    } else {
      setTeam((prev) => prev.filter((x) => x !== id));
    }
  }

  /**
   * ผู้ใช้เปลี่ยนการเลือกเรท -> ถ้าได้ช่องที่ให้บริการได้ คัดลอกค่าบริการมาเป็นค่าจ้าง (fee)
   * ใช้ราคา "หลังหักส่วนลด" (net_price) เหมือนฝั่งกายภาพที่คัดลอก special_price
   * ไม่งั้นส่วนลดที่ตั้งไว้ในตารางเรทจะไม่มีผลกับเคสเลย ลูกค้าโดนเก็บเต็มราคา
   * "คัดลอก" ไม่ใช่ "อ้างอิง" — แก้ค่าจ้างทีหลังได้ และเคสเก่าไม่เปลี่ยนตามเมื่อราคาในตารางเรทถูกแก้
   * ทำเฉพาะตอนผู้ใช้กดเลือกเอง (ไม่ใช่ตอนโหลดเคสมาแก้) จึงไม่ทับ fee ที่บันทึกไว้เดิม
   */
  function applySelection(next) {
    setForm((prev) => {
      const merged = { ...prev, ...next };
      // เปลี่ยนตัวเลือกบริการแล้วค่าจ้างเดิมไม่ใช่ default ของบริการใหม่อีกต่อไป
      // ล้างก่อน แล้วเติมค่าของเรทใหม่เมื่อเลือกครบ; ถ้าเรทใหม่ยังไม่ตั้งค่า ช่องต้องว่างให้เห็นจริง
      merged.staff_pay = '';
      const fmt = matrix?.formats.find((f) => f.format_id === Number(merged.pkg_format_id));
      if (fmt && !fmt.graded) merged.pkg_grade_id = ''; // รูปแบบไม่อิงเกรด ล้างเกรดทิ้ง
      const surcharge = ENGLISH_SURCHARGE[fmt?.category] ?? 0;
      if (!surcharge) merged.pkg_english = false; // ย้ายไปหมวดที่ไม่มีค่าภาษา ธงต้องไม่ค้าง
      // เปลี่ยนรูปแบบบริการ = ความยาวของบริการเปลี่ยน → วันสิ้นสุดตามจำนวนวันของหมวดใหม่
      // (เฉพาะตอนเปลี่ยนรูปแบบ ไม่ใช่ตอนเปลี่ยนเกรด/ระดับ — ไม่งั้นวันสิ้นสุดที่แก้เองจะถูกทับทุกครั้ง)
      const qty = packQty(merged.pkg_quantity);
      if ('pkg_format_id' in next) merged.end_date = endDateFor(merged.start_date, fmt?.category, qty) ?? merged.end_date;
      const gid = fmt?.graded ? (merged.pkg_grade_id === '' ? null : Number(merged.pkg_grade_id)) : null;
      if (fmt && merged.pkg_staff_tier && (!fmt.graded || gid)) {
        const r = lookupRate(fmt.format_id, gid, merged.pkg_staff_tier);
        if (r && r.available && r.customer_price != null) {
          merged.fee = String(timesQty((r.net_price ?? r.customer_price) + (merged.pkg_english ? surcharge : 0), qty));
          // ค่าจ้างพนักงานคัดลอกมาคู่กันเสมอ — เป็นตัวตั้งของยอดที่พนักงานจะเห็นตอนปิดเคส
          if (r.staff_pay != null) merged.staff_pay = String(timesQty(r.staff_pay, qty));
        }
      }
      return merged;
    });
  }

  /**
   * ติ๊ก/เอาติ๊กค่าภาษาอังกฤษออก -> บวก/ลบค่าภาษาจาก fee ที่อยู่ในช่องตอนนี้
   * บวกลบจากตัวเลขปัจจุบัน ไม่ใช่ตั้งใหม่จากตารางเรท — เคสที่ตกลงราคาพิเศษไว้ต้องไม่ถูกทับ
   */
  function toggleEnglish(on) {
    const add = isPhysio ? physioEnglishFee : englishFee;
    setForm((prev) => {
      const merged = { ...prev, pkg_english: on };
      if (prev.fee !== '' && add) {
        // ค่าภาษาคิดต่อแพ็ก (ต่อเดือน/ต่อแพ็กกายภาพ) — ซื้อสองแพ็กบวกสองเท่า
        const extra = timesQty(add, packQty(prev.pkg_quantity));
        merged.fee = String(Math.max(Number(prev.fee) + (on ? extra : -extra), 0));
      }
      return merged;
    });
  }

  const isHomecare = form.service_kind === 'homecare';
  const isPhysio = form.service_kind === 'physio';

  const selPhysioId = form.physio_package_id === '' ? null : Number(form.physio_package_id);
  const selectedPhysio = physio.find((p) => p.physio_package_id === selPhysioId) ?? null;

  // ปกติเสนอเฉพาะแพ็คเกจที่ยังเปิดขาย — แต่เคสเก่าที่ผูกแพ็คเกจซึ่งปิดขายไปแล้วต้องยังเห็นของตัวเอง
  // ไม่งั้น dropdown จะเด้งเป็นค่าว่างแล้วแพ็คเกจของเคสนั้นหายไปเงียบๆ ตอนกดบันทึก
  /* เคสที่เริ่มก่อนเข้าระบบเลือกแพ็กที่ปิดขายไปแล้วได้ — ลูกค้าซื้อไว้ตอนที่แพ็กยังขายอยู่ (server ก็ยอมเฉพาะกรณีนี้) */
  const physioOptions = physio.filter((p) => p.active || p.physio_package_id === selPhysioId || form.joined_midway);

  /* หมวดของอุปกรณ์เสริม (หน้า "หมวดหมู่" · 19 พ.ย. 2569) — คำแนะนำตอนพิมพ์ชื่อ + เติมราคา
     รูปแบบบริการ Homecare จัดกลุ่มตามประเภท รายวัน/สัปดาห์/เดือน ของตัวเอง (หมวดแพ็กเกจแยกเอาออกแล้ว — ซ้ำกับหน้าแพ็คเกจ) */
  const cats = useCategories();
  const formatGroups = ['daily', 'weekly', 'monthly'].map((cat) => ({
    label: CATEGORY_LABELS[cat],
    items: matrix?.formats.filter((f) => f.category === cat) ?? [],
  })).filter((g) => g.items.length > 0);
  const equipmentNames = categoryItemNames(cats?.categories, 'equipment');
  // ป้ายใต้ชื่อในรายการแนะนำ: หมวด · ค่าเช่า/ราคาขาย ที่ตั้งไว้
  const equipmentHint = (e) => {
    const rent = equipmentPrice(cats, e.name, 'rent');
    const sale = equipmentPrice(cats, e.name, 'sale');
    return [e.group, rent != null && `เช่า ${formatBaht(rent)}`, sale != null && `ขาย ${formatBaht(sale)}`].filter(Boolean).join(' · ');
  };
  // ค่าภาษาอังกฤษของแพ็คกายภาพที่เลือก (ตั้งรายแพ็คที่หน้าแพ็คเกจ) — 0 = แพ็คนี้ไม่มีตัวเลือกภาษาอังกฤษ
  const physioEnglishFee = Number(selectedPhysio?.english_fee ?? 0);

  // ค่าตอบแทนพนักงานที่แพ็คเกจ/เรทซึ่งเลือกอยู่ตอนนี้กำหนดไว้ — ตัวตั้งของช่อง "ค่าจ้างพนักงาน"
  const qty = packQty(form.pkg_quantity);
  const packagePayPerPack = isPhysio
    ? selectedPhysio?.staff_pay ?? null
    : currentRate?.available
      ? currentRate.staff_pay ?? null
      : null;
  // ซื้อหลายแพ็ก = ค่าตอบแทนตามแพ็กคูณจำนวน (server คิดสูตรเดียวกันใน payFromService)
  const packagePay = packagePayPerPack == null ? null : timesQty(packagePayPerPack, qty);
  const pickedService = isPhysio ? Boolean(selectedPhysio) : Boolean(currentRate);

  /* ---------- แก้เคส: เปลี่ยนแพ็คเกจจากของเดิมไหม และจะกระทบอะไรบ้าง ---------- */
  const serviceLocked = isEdit && TERMINAL_STATUSES.includes(original?.status);
  const serviceChanged =
    isEdit && original != null &&
    (SERVICE_ID_FIELDS.some((f) => String(original[f] ?? '') !== String(form[f] ?? ''))
      || packQty(original.pkg_quantity) !== qty); // เปลี่ยนจำนวนแพ็ก = ค่าบริการ/ค่าจ้าง/ใบแจ้งหนี้เปลี่ยนตามเหมือนเปลี่ยนแพ็ก

  /** ชื่อบริการจากชุดตัวเลือก — ใช้ทั้งของเดิมและของใหม่ในกล่องยืนยัน */
  function serviceText(s) {
    const n = packQty(s.pkg_quantity);
    if (s.physio_package_id !== '' && s.physio_package_id != null) {
      const p = physio.find((x) => x.physio_package_id === Number(s.physio_package_id));
      const base = p ? `${p.name} (${p.sessions} ครั้ง)` : `แพ็คเกจกายภาพ #${s.physio_package_id}`;
      return n > 1 ? `${base} × ${n} แพ็ก` : base;
    }
    if (s.pkg_format_id !== '' && s.pkg_format_id != null) {
      const f = matrix?.formats.find((x) => x.format_id === Number(s.pkg_format_id));
      const g = matrix?.grades.find((x) => x.grade_id === Number(s.pkg_grade_id));
      return [f?.name ?? `รูปแบบ #${s.pkg_format_id}`, s.pkg_grade_id !== '' && g?.name, s.pkg_staff_tier,
        n > 1 && `× ${n} ${packUnit(f?.category)}`]
        .filter(Boolean).join(' · ');
    }
    return 'ไม่ระบุบริการ';
  }

  const moneyText = (v) => (v === '' || v == null ? 'ไม่ระบุ' : formatBaht(Number(v)));

  /* ใบที่ระบบจะปรับยอดให้ตามเคส — ต้องตรงกับเงื่อนไขของ syncOpenFromCase ฝั่ง server
     ที่เหลือ (แบ่งงวด/แตกรายครั้ง/รับเงินแล้ว/ชำระแล้ว) จะไม่ถูกแตะ แต่ขึ้นป้าย "แพ็คเกจไม่ตรง" ให้ไปตรวจเอง */
  const syncedInvoices = caseInvoices.filter(
    (v) => (v.status === 'draft' || v.status === 'issued') && !v.has_items && !v.is_plan_part && v.paid_amount === 0,
  );
  const untouchedInvoices = caseInvoices.filter((v) => !syncedInvoices.includes(v));

  /* ผู้รับผิดชอบหลักตำแหน่งไม่ตรงกับบริการใหม่ (เช่น CG ค้างอยู่ในเคสที่เปลี่ยนเป็นกายภาพ)
     ไม่บล็อก — คนระดับสูงกว่าทำงานระดับต่ำกว่าได้จริง แต่ต้องบอกให้รู้ก่อนบันทึก */
  const assignee = form.assigned_to ? staff.find((e) => e.employee_id === form.assigned_to) : null;
  const assigneeMismatch =
    serviceChanged && assignee && wantedPositions && !wantedPositions.includes(assignee.position)
    && !coverPositions?.includes(assignee.position); // ตำแหน่งสูงกว่าไปแทนได้ — ไม่ต้องเตือน

  /**
   * ช่องค่าจ้างว่างอยู่ + แพ็คเกจที่เลือกมีค่าตอบแทนกำหนดไว้ -> เติมให้เอง
   *
   * ครอบกรณีที่ applySelection/applyPhysio ไม่ครอบ: เปิดฟอร์มแก้เคสเก่าที่ยังไม่มีค่าจ้าง
   * และเคสที่แพ็คเกจเพิ่งถูกตั้งค่าตอบแทนทีหลัง (ตอนเปิดเคสยังไม่มีตัวเลขให้คัดลอก)
   * ไม่ทับค่าที่กรอกไว้แล้ว — เคสที่ตกลงค่าจ้างพิเศษต้องคงตัวเลขของตัวเอง
   */
  useEffect(() => {
    if (packagePay == null) return;
    setForm((prev) => (prev.staff_pay === '' ? { ...prev, staff_pay: String(packagePay) } : prev));
  }, [packagePay]);

  /**
   * เปลี่ยนสายบริการ -> ล้างสิ่งที่เลือกไว้ของสายเดิม
   * ไม่ล้าง ค่าที่ค้างจะถูกส่งไปบันทึกด้วย กลายเป็นเคสที่มีทั้งเรท Homecare และแพ็คเกจกายภาพบำบัด
   * (ฝั่ง server ล้างซ้ำให้อีกชั้น — ที่นี่ล้างเพื่อให้สิ่งที่เห็นบนจอตรงกับสิ่งที่จะถูกบันทึก)
   * ล้างค่าจ้างเดิมทันที — ป้องกันค่าของบริการเก่าค้างอยู่ถ้าบริการใหม่ยังไม่ตั้ง staff_pay
   */
  function changeKind(kind) {
    setForm((prev) => ({
      ...prev,
      service_kind: kind,
      staff_pay: '',
      // เปลี่ยนสาย = ล้างธงภาษาเสมอ — ค่าภาษาของสองสายคนละจำนวน ธงค้างไว้แล้ว fee ไม่ได้บวกจริง
      ...(kind !== prev.service_kind ? { pkg_english: false } : null),
      ...(kind !== 'homecare' ? { pkg_format_id: '', pkg_grade_id: '', pkg_staff_tier: '' } : null),
      ...(kind !== 'physio' ? { physio_package_id: '' } : null),
    }));
  }

  /** เลือกแพ็คเกจกายภาพบำบัด -> คัดลอกราคาพิเศษมาเป็นค่าจ้าง (คัดลอก ไม่ใช่อ้างอิง เหมือนฝั่ง Homecare) */
  function applyPhysio(value) {
    setForm((prev) => {
      const merged = { ...prev, physio_package_id: value, staff_pay: '' };
      const p = physio.find((x) => x.physio_package_id === Number(value));
      // แพ็คใหม่ไม่มีค่าภาษา = ธงต้องไม่ค้าง · มี = ติ๊กค้างไว้ได้ แล้วบวกค่าภาษาของแพ็คใหม่ให้
      const english = Number(p?.english_fee ?? 0);
      if (!english) merged.pkg_english = false;
      const n = packQty(merged.pkg_quantity);
      if (p && p.special_price != null) merged.fee = String(timesQty(p.special_price + (merged.pkg_english ? english : 0), n));
      if (p && p.staff_pay != null) merged.staff_pay = String(timesQty(p.staff_pay, n));
      return merged;
    });
  }

  /** ติ๊ก/เอาติ๊ก "เคสนี้เริ่มก่อนเข้าระบบ" — เอาออก = ล้างยอดยกมา และแพ็กที่ปิดขายแล้วเลือกต่อไม่ได้ */
  function toggleMidway(on) {
    setForm((prev) => {
      if (on) return { ...prev, joined_midway: true };
      const pkg = physio.find((x) => x.physio_package_id === Number(prev.physio_package_id));
      return { ...prev, ...CARRY_BLANK, ...(pkg && !pkg.active ? { physio_package_id: '' } : null) };
    });
  }

  /**
   * เปลี่ยนจำนวนแพ็กที่ซื้อ (17 พ.ย. 2569) -> ค่าบริการ/ค่าจ้างในช่องปรับตามสัดส่วน · วันสิ้นสุด (Homecare) ยืดตาม
   * ปรับตามสัดส่วนจากตัวเลขในช่องตอนนี้ ไม่ใช่ตั้งใหม่จากตารางเรท — ราคาต่อแพ็กที่ตกลงพิเศษไว้จึงไม่ถูกทับ
   * (ตกลงเดือนละ 28,000 แล้วซื้อสองเดือน = 56,000 ไม่ใช่เด้งกลับไปราคาตาราง)
   */
  function changeQty(raw) {
    setForm((prev) => {
      const before = packQty(prev.pkg_quantity);
      const after = packQty(raw);
      const next = { ...prev, pkg_quantity: raw };
      if (after === before) return next;
      next.fee = scaleByQty(prev.fee, before, after);
      next.staff_pay = scaleByQty(prev.staff_pay, before, after);
      const fmt = prev.service_kind === 'homecare'
        ? matrix?.formats.find((f) => f.format_id === Number(prev.pkg_format_id))
        : null;
      next.end_date = endDateFor(prev.start_date, fmt?.category, after) ?? prev.end_date;
      return next;
    });
    setFieldErrors((prev) => (prev.pkg_quantity ? { ...prev, pkg_quantity: undefined } : prev));
  }

  /**
   * เลือกผู้รับบริการ -> ผูก patient_id + คัดลอกข้อมูลตัวตน (snapshot) เข้าเคส และดึงผู้ว่าจ้างที่ผูกไว้มาแสดง
   * "คัดลอก" ไม่ใช่ "อ้างอิง" — เคสที่ปิดแล้วคงข้อมูล ณ วันให้บริการไว้แม้แฟ้มผู้รับบริการจะแก้ทีหลัง
   */
  function pickPatient(p) {
    setPickedPatient(p);
    loadRelation(p);
    const cust = p.customer ?? (p.customer_id ? { customer_id: p.customer_id, name: p.customer_name } : null);
    setPayer(cust);
    setForm((prev) => ({
      ...prev,
      patient_id: p.patient_id,
      customer_id: p.customer_id ?? '',
      client_name: p.name ?? '',
      patient_gender: p.gender ?? '',
      patient_age: p.age ?? ageFromBirthDate(p.birth_date) ?? '',
      medical_history: p.medical_history ?? '',
      address: p.address ?? '',
    }));
  }

  /** เลิกเลือกผู้รับบริการ -> กลับไปโหมดค้นหา/สร้างใหม่ (ข้อมูลที่เติมไว้ไม่ล้าง เผื่อสร้างแฟ้มใหม่จากข้อมูลเดิม) */
  function unpickPatient() {
    setPickedPatient(null);
    relationSaved.current = ''; // ค่าที่พิมพ์ค้างไว้ ใช้กับแฟ้มใหม่ต่อได้
    setQuery('');
    setForm((prev) => ({ ...prev, patient_id: '' }));
  }

  function pickPayer(c) {
    setPayer(c);
    setPayerQuery('');
    setPayerMatches([]);
    setForm((prev) => ({ ...prev, customer_id: c.customer_id }));
  }

  function unpickPayer() {
    setPayer(null);
    setForm((prev) => ({ ...prev, customer_id: '' }));
  }

  // ค้นหาผู้รับบริการที่ server — โชว์เฉพาะเมื่อยังไม่ได้เลือกและมีการพิมพ์
  useEffect(() => {
    if (form.patient_id || !query.trim()) {
      setMatches([]);
      return;
    }
    /* ธง cancelled: พิมพ์ต่อระหว่างที่คำค้นก่อนหน้ายังไม่กลับมา ผลของคำเก่าที่มาถึงทีหลัง
       จะทับรายการที่ตรงกับสิ่งที่พิมพ์อยู่จริง (debounce กันได้แค่จำนวนครั้งที่ยิง ไม่ได้กันลำดับที่ตอบกลับ) */
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .listPatients({ q: query.trim(), per_page: 8 })
        .then((r) => !cancelled && setMatches(r.data))
        .catch(() => {});
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, form.patient_id]);

  /**
   * เลือกผู้ว่าจ้างแล้ว -> ดึงผู้รับการดูแลที่อยู่ใต้ลูกค้ารายนั้นมาเสนอให้เลือกทันที
   * ลูกค้าหนึ่งคนมักจ้างดูแลคนในบ้านเดิมซ้ำๆ (พ่อ/แม่) การให้กดเลือกเลยเร็วกว่าพิมพ์ค้นหาใหม่ทุกครั้ง
   */
  useEffect(() => {
    if (isEdit || !form.customer_id || form.patient_id) {
      setOwnPatients([]);
      return;
    }
    api
      .listPatients({ customer_id: form.customer_id, per_page: 20 })
      .then((r) => setOwnPatients(r.data))
      .catch(() => setOwnPatients([]));
  }, [isEdit, form.customer_id, form.patient_id]);

  // ค้นหาผู้ว่าจ้าง (customer) สำหรับผูกกับผู้รับบริการใหม่
  useEffect(() => {
    if (form.customer_id || !payerQuery.trim()) {
      setPayerMatches([]);
      return;
    }
    const timer = setTimeout(() => {
      api.listCustomers({ q: payerQuery.trim(), per_page: 8 }).then((r) => setPayerMatches(r.data)).catch(() => {});
    }, 250);
    return () => clearTimeout(timer);
  }, [payerQuery, form.customer_id]);

  /* ---------- ต่อเคส (?renew=CASE-0005) ----------
     คัดลอกทุกอย่างจากรอบก่อนมาเป็นค่าเริ่มต้น: ผู้ว่าจ้าง ผู้รับบริการ บริการ ค่าบริการ อุปกรณ์เสริม ที่อยู่ พิกัด พนักงาน
     แก้ได้ทุกช่องก่อนบันทึก (ลูกค้าต่อแล้วเปลี่ยนแพ็คเกจ/ราคาได้) · ทีมดูแลรอบก่อน server ใส่ให้เองตอนบันทึก */
  const renewFrom = !isEdit ? searchParams.get('renew') : null;
  const [renewSource, setRenewSource] = useState(null);
  /* ของรอบก่อนที่หน้าต่อเคสใช้สรุป/ตัดสินใจ — แต่ละชิ้นโหลดแยกกัน ชิ้นไหนล้ม = null แล้วบอกบนจอ ไม่ล้มทั้งหน้า
     invoices = ใบที่ยังไม่ยกเลิก · extras = ค่าใช้จ่ายเพิ่มเติมที่ยังไม่ออกใบ · visits = กะทั้งหมด · team = ทีมดูแล */
  const [renewInfo, setRenewInfo] = useState(null);
  // ซื้อขาด/หัตถการของรอบก่อน — ไม่ต่อให้เอง (ดู carriesOver) แต่โชว์ให้กดต่อทีละรายการ
  const [renewLeftover, setRenewLeftover] = useState([]);
  // คนของรอบก่อนที่ตามมาไม่ได้ (ลาออก/พักงาน/ย้ายไปสายสำนักงาน) — บอกให้รู้ ไม่ใช่หายไปเงียบๆ
  const [renewDropped, setRenewDropped] = useState([]);
  /* แบบกะที่ผู้ใช้ติ๊กเลือก (key ของ shiftPatterns) — ลงให้หลังเปิดเคสเฉพาะที่ติ๊ก
     เดิมติ๊กไว้ให้ทุกแบบ (เอาติ๊กออกเอง) ผู้ใช้เจอ 19 พ.ย. 2569: ต่อเคสแล้วระบบลงนัดให้เองโดยไม่ได้ตั้งใจ
     (KN690202546-R2 แพ็กกายภาพ 30 ครั้ง อายุ 6 เดือน — แบบแรก "ทุกวันพุธ" กินโควตาไป 25 นัดจนถึง พ.ค. 2570
      แบบที่เหลือลงไม่ได้เพราะเกินแพ็ก) → เปลี่ยนเป็นไม่ติ๊กไว้ก่อน ต้องเลือกเองว่าจะลงแบบไหน */
  const [patternsPicked, setPatternsPicked] = useState([]);
  const [issuingExtras, setIssuingExtras] = useState(false);
  useEffect(() => {
    if (!renewFrom) return;
    const soft = (p) => p.catch(() => null);
    Promise.all([
      soft(api.listInvoices({ case_id: renewFrom, per_page: 100 }).then((r) => r.data.filter((v) => v.status !== 'cancelled'))),
      soft(api.unbilledExtras(renewFrom)),
      soft(api.listVisits(renewFrom)),
      soft(api.listCaseTeam(renewFrom)),
    ]).then(([invoices, extras, visits, team]) => setRenewInfo({ invoices, extras, visits, team }));
    api
      .getCase(renewFrom)
      .then((c) => {
        const filled = { ...BLANK };
        for (const key of Object.keys(BLANK)) filled[key] = c[key] ?? '';
        if (filled.client_name === PATIENT_PENDING) filled.client_name = '';
        Object.assign(filled, splitAddons((c.addons ?? []).filter(carriesOver), { keepVn: false }));
        setRenewLeftover((c.addons ?? []).filter((a) => !carriesOver(a)));
        if (!filled.service_kind) {
          if (filled.physio_package_id !== '') filled.service_kind = 'physio';
          else if (filled.pkg_format_id !== '') filled.service_kind = 'homecare';
          // เคสเก่าที่ตั้งประเภทเคสเป็นกายภาพไว้ (ไม่มีแพ็คเกจ) — เกณฑ์เดียวกับ serviceKindOf ในรายการ
          else if (c.case_type === 'physiotherapy') filled.service_kind = 'physio';
        }
        Object.assign(filled, nextRoundDates(c.start_date, c.end_date, todayTH()));
        Object.assign(filled, CARRY_BLANK); // รอบใหม่เริ่มในระบบเต็มรอบ — ยอดยกมาของรอบก่อนไม่ตามมา
        setForm(filled);
        initial.current = JSON.stringify(filled);
        setRenewSource(c);
        if (c.customer_id) setPayer({ customer_id: c.customer_id, name: c.customer_name });
        // แฟ้มผู้รับบริการเดิม — โชว์เป็นผู้รับบริการที่เลือกอยู่ (ไม่ทับข้อมูลในฟอร์มด้วยข้อมูลแฟ้ม รอบก่อนอาจแก้ไว้แล้ว)
        if (c.patient_id) {
          api.getPatient(c.patient_id).then((p) => { setPickedPatient(p); loadRelation(p); }).catch(() => {});
        }
      })
      .catch((err) => setError(err.message));
  }, [renewFrom]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------- แพ็กกายภาพเสริมของเคส Homecare (?addon_of=KN…) ----------
     เปิดเป็นเคสกายภาพแยกของผู้รับบริการคนเดิม (server ผูก addon_of และตรวจว่าเป็นคนเดียวกัน)
     คัดลอกเฉพาะตัวตน/ผู้ว่าจ้าง/ที่อยู่/พิกัด — ไม่เอาบริการ ราคา วันที่ อุปกรณ์ หรือพนักงานของ Homecare
     (คนดูแล Homecare ไม่ใช่นักกายภาพ · ราคา/วันที่เป็นของแพ็กใหม่ทั้งหมด) · สายบริการล็อกเป็นกายภาพ */
  const addonOf = !isEdit && !renewFrom ? searchParams.get('addon_of') : null;
  const [addonParent, setAddonParent] = useState(null);
  useEffect(() => {
    if (!addonOf) return;
    api
      .getCase(addonOf)
      .then((c) => {
        const filled = { ...BLANK };
        for (const key of ADDON_COPY) filled[key] = c[key] ?? '';
        if (filled.client_name === PATIENT_PENDING) filled.client_name = '';
        filled.service_kind = 'physio';
        setForm(filled);
        initial.current = JSON.stringify(filled);
        setAddonParent(c);
        if (c.customer_id) setPayer({ customer_id: c.customer_id, name: c.customer_name });
        if (c.patient_id) {
          api.getPatient(c.patient_id).then((p) => { setPickedPatient(p); loadRelation(p); }).catch(() => {});
        }
      })
      .catch((err) => setError(err.message));
  }, [addonOf]); // eslint-disable-line react-hooks/exhaustive-deps

  /* แพ็กกายภาพเสริมที่ซื้อมาพร้อมเคส Homecare ใหม่ (ไม่บังคับ) — บันทึกแล้วเปิดเป็นเคสกายภาพแยกที่ผูก addon_of
     ให้ทันทีหลังเคส Homecare เกิด (เส้นเดียวกับปุ่ม "+ เพิ่มแพ็กกายภาพ" ในป๊อปอัปเคส · server ตรวจซ้ำทุกข้อ)
     เก็บแยกจาก form: ไม่ใช่ช่องของเคส Homecare และต้องไม่ถูกส่งไปกับเคสนั้น */
  /* bill_with_parent = ออกใบแจ้งหนี้ใบเดียวกับ Homecare (แพ็กเป็นบรรทัดหนึ่งในใบ · มัดจำหักจากค่า Homecare)
     ค่าเริ่มต้น = รวมใบ (ดร.ธงชัย 9 พ.ย. 2569) · ติ๊กออก = แพ็กมีใบแจ้งหนี้ของตัวเอง */
  const ADDON_BLANK = { physio_package_id: '', fee: '', start_date: '', bill_with_parent: true };
  const [physioAddon, setPhysioAddon] = useState(ADDON_BLANK);
  const canAddPhysio = !isEdit && !addonOf && isHomecare;
  const addonPkg = physio.find((p) => p.physio_package_id === Number(physioAddon.physio_package_id)) ?? null;
  const wantPhysioAddon = canAddPhysio && Boolean(addonPkg);

  /* ---------- เคสอีกสายของผู้รับบริการคนเดียวกัน (ทางเลือก A · ผู้ใช้เลือก 10 พ.ย. 2569) ----------
     ต้นเหตุของเคสกายภาพที่ไม่ได้ผูก (เช่น KN690202502): เปิดเคสใหม่โดยไม่รู้ว่าคนนี้มีเคสอีกสายเดินอยู่
     ทักในฟอร์มตั้งแต่ก่อนบันทึก — สองทิศทาง:
       1) เปิดกายภาพ ขณะมี Homecare เดินอยู่ → เลือก "เปิดเป็นแพ็กเสริมของเคสนั้น" (ค่าเริ่มต้น) หรือ "เคสแยก"
       2) เปิด Homecare ขณะมีกายภาพเดินอยู่ (ยังไม่ผูก) → ติ๊กผูกเป็นแพ็กเสริมของเคสใหม่ (ติ๊กไว้ให้แล้ว)
     ไม่ทำตอนแก้เคส / ต่อเคส / เปิดจาก "+ เพิ่มแพ็กกายภาพ" (มีแม่อยู่แล้ว) · server ตรวจซ้ำทุกข้อตอนผูก */
  const offerLink = !isEdit && !renewFrom && !addonOf;
  const [patientCases, setPatientCases] = useState([]);
  useEffect(() => {
    if (!offerLink || !form.patient_id) {
      setPatientCases([]);
      return undefined;
    }
    let stale = false;
    api.getPatient(form.patient_id)
      .then((p) => !stale && setPatientCases(p.cases ?? []))
      .catch(() => !stale && setPatientCases([])); // โหลดไม่ได้ = ไม่ทัก (เปิดเคสได้ตามปกติ ผูกทีหลังในป๊อปอัปได้)
    return () => { stale = true; };
  }, [offerLink, form.patient_id]);
  const openCase = (c) => !['closed', 'cancelled'].includes(c.status) && !c.addon_of;
  const homecareParents = isPhysio ? patientCases.filter((c) => openCase(c) && serviceKindOf(c) === 'homecare') : [];
  const orphanPhysio = isHomecare ? patientCases.filter((c) => openCase(c) && serviceKindOf(c) === 'physio') : [];
  // ทิศทาง 1: null = ยังไม่ได้เลือกเอง → ค่าเริ่มต้นคือเคส Homecare แรก · '' = เคสแยก
  const [linkChoice, setLinkChoice] = useState(null);
  const [linkBill, setLinkBill] = useState(false); // รวมใบกับ Homecare — ปริยายใบแยก (ใบ Homecare อาจออกไปแล้ว)
  const linkParent = linkChoice === null || (linkChoice && !homecareParents.some((c) => c.case_id === linkChoice))
    ? homecareParents[0]?.case_id ?? ''
    : linkChoice;
  // ทิศทาง 2: เก็บรายการที่ "ติ๊กออก" — ค่าเริ่มต้นผูกทุกเคส
  const [orphanSkip, setOrphanSkip] = useState(() => new Set());
  const orphansToLink = orphanPhysio.filter((c) => !orphanSkip.has(c.case_id));
  /* ต่อเคส Homecare: คอร์สกายภาพของรอบก่อน "จองย้าย" มารอบใหม่ — ย้ายจริงเมื่อรอบใหม่เริ่ม (วิธี A แบบจองย้าย · 10 พ.ย. 2569)
     ย้ายได้ = ยังเดิน + เก็บเงินใบแยก · แพ็กรวมใบเทาไว้พร้อมเหตุผล (บรรทัดเงินอยู่ในใบรอบก่อน ย้ายแล้วเก็บซ้ำ)
     ติ๊กไว้ให้แล้วทุกแพ็ก — เก็บรายการที่ "ติ๊กออก" · server ตรวจซ้ำว่าย้ายได้จริง */
  const [prevPacks, setPrevPacks] = useState([]);
  useEffect(() => {
    if (!renewFrom) return undefined;
    let stale = false;
    api.physioAddons(renewFrom)
      .then((rows) => !stale && setPrevPacks(rows.filter((a) => !['closed', 'cancelled'].includes(a.status))))
      .catch(() => !stale && setPrevPacks([]));
    return () => { stale = true; };
  }, [renewFrom]);
  const [carrySkip, setCarrySkip] = useState(() => new Set());
  const carryable = isHomecare ? prevPacks.filter((a) => !a.bill_with_parent) : [];
  const carryIds = carryable.filter((a) => !carrySkip.has(a.case_id)).map((a) => a.case_id);

  // ชื่อบริการของเคสอีกสาย — title ตั้งอัตโนมัติเป็น "บริการ · ชื่อผู้รับบริการ" จึงเอาท่อนแรก
  const caseLabel = (c) => c.physio_package_name
    || String(c.title ?? '').split(' · ')[0]
    || caseCode(c.case_id);
  function pickAddonPkg(value) {
    const p = physio.find((x) => x.physio_package_id === Number(value));
    // ราคาพิเศษของแพ็กเติมให้ แก้ทับได้ · เลิกเลือก = ล้างทั้งชุด
    setPhysioAddon((prev) => (value ? { ...prev, physio_package_id: value, fee: p?.special_price != null ? String(p.special_price) : '' } : ADDON_BLANK));
  }

  /* ต่อเคสแพ็คเกจ Homecare — วันสิ้นสุดรอบใหม่ตามจำนวนวันของรูปแบบบริการ (กติกาเดียวกับตอนกรอกวันเริ่ม)
     ไม่ใช่ความยาวของรอบก่อน ซึ่งอาจถูกแก้สั้น/ยาวเป็นกรณีพิเศษ · ตารางเรทโหลดคนละจังหวะกับเคส
     จึงรอให้มีทั้งคู่แล้วปรับครั้งเดียว (ผู้ใช้แก้ทับได้ตามปกติหลังจากนั้น) */
  const renewDatesApplied = useRef(false);
  useEffect(() => {
    if (!renewSource || !matrix || renewDatesApplied.current) return;
    renewDatesApplied.current = true;
    const fmt = renewSource.pkg_format_id
      ? matrix.formats.find((f) => f.format_id === renewSource.pkg_format_id)
      : null;
    setForm((prev) => {
      const end = endDateFor(prev.start_date, fmt?.category, prev.pkg_quantity);
      if (!end || end === prev.end_date) return prev;
      const next = { ...prev, end_date: end };
      initial.current = JSON.stringify(next); // ค่าตั้งต้นของฟอร์ม ไม่ใช่ "ยังไม่บันทึก"
      return next;
    });
  }, [renewSource, matrix]);

  /* ต่อเคส: ทีมรอบก่อนตามมาเป็นค่าเริ่มต้น (นำออกได้ในส่วนจับคู่พนักงาน) — เฉพาะคนที่ยังรับงานได้
     ต้องรอทั้งเคส ทีม และรายชื่อพนักงานที่รับงานได้ แล้วตั้งครั้งเดียว · รายชื่อพนักงานโหลดไม่ขึ้น = ไม่ตัดใครทิ้ง
     (ไม่รู้ว่าใครรับงานได้ ปล่อยให้ server ตรวจตอนบันทึกแทน) */
  /* renewTeamReady = ตั้งทีมจากรอบก่อนให้แล้ว จึงส่งทีมที่เลือกไปกับการเปิดเคสได้
     ยังไม่พร้อม (ทีมรอบก่อน/รายชื่อพนักงานโหลดไม่ขึ้น) = ไม่ส่ง ให้ server พาทีมรอบก่อนมาเองแบบเดิม
     ไม่งั้นจะส่ง [] ไปแล้วทีมรอบก่อนหายทั้งชุด */
  const [renewTeamReady, setRenewTeamReady] = useState(false);
  useEffect(() => {
    if (!renewSource || !renewInfo?.team || staff.length === 0 || renewTeamReady) return;
    setRenewTeamReady(true);
    const canTake = (empId) => staff.some((e) => e.employee_id === empId && e.can_take_cases);
    const prior = [renewSource.assigned_to, ...renewInfo.team.map((t) => t.employee_id)]
      .filter((x, i, all) => x && all.indexOf(x) === i);
    const [main = '', ...rest] = prior.filter(canTake);
    setRenewDropped(
      prior.filter((x) => !canTake(x)).map((x) => {
        const t = renewInfo.team.find((m) => m.employee_id === x);
        return t?.name ?? (x === renewSource.assigned_to ? renewSource.assigned_name : null) ?? x;
      }),
    );
    setTeam(rest);
    setForm((prev) => {
      if (prev.assigned_to === main) return prev;
      const next = { ...prev, assigned_to: main };
      initial.current = JSON.stringify(next); // ค่าตั้งต้นของฟอร์ม ไม่ใช่ "ยังไม่บันทึก"
      return next;
    });
  }, [renewSource, renewInfo, staff, renewTeamReady]);

  // เปิดเคสจากหน้าผู้รับการดูแล (?patient_id=PAT-0001) -> เลือกผู้รับบริการรายนั้นให้เลย
  useEffect(() => {
    if (isEdit) return;
    const pid = searchParams.get('patient_id');
    if (!pid) return;
    api.getPatient(pid).then((p) => pickPatient(p)).catch(() => {});
  }, [isEdit]); // eslint-disable-line react-hooks/exhaustive-deps

  // เปิดเคสจากหน้าลูกค้า (?customer_id=CUS-0001) -> รู้ผู้ว่าจ้างแล้ว เหลือเลือก/สร้างผู้รับบริการ
  useEffect(() => {
    if (isEdit) return;
    const cid = searchParams.get('customer_id');
    if (!cid || searchParams.get('patient_id')) return; // ถ้ามาจากผู้รับบริการ ผู้ว่าจ้างมาเองแล้ว
    api.getCustomer(cid).then((c) => {
      setPayer(c);
      setForm((prev) => ({ ...prev, customer_id: c.customer_id }));
    }).catch(() => {});
  }, [isEdit]); // eslint-disable-line react-hooks/exhaustive-deps

  /* เปิดเคสใหม่จากผลการขายที่กรอกไว้แล้วในแดชบอร์ด kin-chatbot
     (?service_kind=homecare|physio&start_date=&end_date=&fee=&staff_pay=) — เติมให้เลย ไม่ต้องพิมพ์ซ้ำ
     ไม่ทำตอนแก้เคสเดิม/ต่อเคส (renew) — สองทางนั้นมีค่าของเคสจริงอยู่แล้ว ห้ามทับ */
  useEffect(() => {
    if (isEdit || renewFrom) return;
    const kind = searchParams.get('service_kind');
    const startDate = searchParams.get('start_date');
    const endDate = searchParams.get('end_date');
    const fee = searchParams.get('fee');
    const staffPay = searchParams.get('staff_pay');
    if (!kind && !startDate && !endDate && !fee && !staffPay) return;
    setForm((prev) => ({
      ...prev,
      ...((kind === 'homecare' || kind === 'physio') ? { service_kind: kind } : null),
      ...(startDate ? { start_date: startDate } : null),
      ...(endDate ? { end_date: endDate } : null),
      ...(fee ? { fee } : null),
      ...(staffPay ? { staff_pay: staffPay } : null),
    }));
  }, [isEdit, renewFrom]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!isEdit) return;
    api
      .getCase(id)
      .then((c) => {
        const filled = { ...BLANK };
        for (const key of Object.keys(BLANK)) filled[key] = c[key] ?? '';
        if (filled.client_name === PATIENT_PENDING) filled.client_name = '';
        Object.assign(filled, splitAddons(c.addons));
        Object.assign(filled, carryFromCase(c));

        // เคสที่เปิดก่อนมีสองสายไม่มี service_kind — เดาจากสิ่งที่ผูกไว้จริง
        // ไม่เดา ชุด dropdown จะถูกซ่อนแล้วบริการที่เลือกไว้จะหายไปจากสายตา (และโดนล้างทิ้งตอนกดบันทึก)
        if (!filled.service_kind) {
          if (filled.physio_package_id !== '') filled.service_kind = 'physio';
          else if (filled.pkg_format_id !== '') filled.service_kind = 'homecare';
          // เคสเก่าที่ตั้งประเภทเคสเป็นกายภาพไว้ (ไม่มีแพ็คเกจ) — เกณฑ์เดียวกับ serviceKindOf ในรายการ
          else if (c.case_type === 'physiotherapy') filled.service_kind = 'physio';
        }
        setForm(filled);
        initial.current = JSON.stringify(filled);
        setOriginal({ ...filled, status: c.status });

        // มีผู้ว่าจ้างผูกไว้แล้ว — โชว์เป็นลูกค้าที่เลือกอยู่ (ใช้ชื่อจาก SELECT ของเคส ไม่ต้องยิงซ้ำ)
        // ยังไม่มี = ปล่อย payer เป็น null ส่วนผู้ว่าจ้างจะโชว์ช่องค้นหาให้เพิ่มลูกค้าเจ้าของเคส
        if (c.customer_id) setPayer({ customer_id: c.customer_id, name: c.customer_name });
        if (c.patient_id) api.getPatient(c.patient_id).then(loadRelation).catch(() => {});
      })
      .catch((err) => setError(err.message));

    // ไม่ได้ใบ = แค่กล่องยืนยันบอกผลกระทบต่อใบไม่ได้ ไม่ควรกันการแก้เคส
    api
      .listInvoices({ case_id: id, per_page: 100 })
      .then((r) => setCaseInvoices(r.data.filter((v) => v.status !== 'cancelled')))
      .catch(() => setCaseInvoices([]));
  }, [id, isEdit]);

  const isDirty = () => JSON.stringify(form) !== initial.current || relation.trim() !== relationSaved.current
    || Boolean(physioAddon.physio_package_id);

  /*
   * ปิดแท็บ/กดรีเฟรชทั้งที่ยังกรอกค้าง — ให้เบราว์เซอร์ถามก่อน
   * ฟอร์มเปิดเคสเป็นฟอร์มที่ยาวที่สุดในระบบ เสียไปทั้งหมดเพราะเผลอกดปุ่มเดียวคือกู้คืนไม่ได้
   * (เบราว์เซอร์บังคับใช้ข้อความมาตรฐานของตัวเอง กำหนดเองไม่ได้)
   */
  useEffect(() => {
    const onBeforeUnload = (e) => {
      if (saving || !isDirty()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  });

  const field = (key) => ({
    /* name ต้องมี ไม่ใช่แค่ของประดับ — ตอน server ทักว่าช่องไหนผิด โค้ดด้านล่างเลื่อนจอไปหาช่องนั้น
       ด้วย querySelector('[name="..."]') ฟอร์มนี้เคยไม่ใส่ให้เลยหาไม่เจอสักช่อง คนกรอกจึงเห็นแต่
       ข้อความแดงบนสุดแต่ไม่รู้ว่าต้องแก้ตรงไหน ทั้งที่ฟอร์มยาว 2,300px กว่า
       (ฟอร์มลูกค้า/ผู้รับบริการ/พนักงานเขียน name ใส่ทีละช่องเอง จึงไม่เจอปัญหานี้) */
    name: key,
    value: key.endsWith('phone') ? formatPhoneInput(form[key]) : form[key],
    'data-empty': form[key] === '' ? '' : undefined, // ช่องวันที่ว่าง → ตัวอักษร วว/ดด/ปปปป สีเทา (ดู index.css)
    'aria-invalid': fieldErrors[key] ? true : undefined,
    onChange: (e) => {
      setForm((prev) => ({ ...prev, [key]: key.endsWith('phone') ? formatPhoneInput(e.target.value) : e.target.value }));
      // แก้ช่องที่เพิ่งโดนทักแล้ว ข้อความเตือนควรหายไปทันที ไม่ใช่ค้างจนกว่าจะกดบันทึกอีกรอบ
      setFieldErrors((prev) => (prev[key] ? { ...prev, [key]: undefined } : prev));
    },
  });

  // มีผู้ว่าจ้างแล้ว (เลือกจากระบบ หรือเพิ่มใหม่) = เปิดเคสได้โดยยังไม่ต้องรู้ชื่อผู้รับบริการ
  const payerKnown = Boolean(form.customer_id || newPayer);

  /* ---------- อุปกรณ์เสริม: เพิ่ม/แก้/ลบทีละแถว ---------- */
  const setAddon = (i, key, value) => {
    setForm((prev) => ({
      ...prev,
      addons: prev.addons.map((a, j) => (j === i ? { ...a, [key]: value } : a)),
    }));
    const errKey = `addons.${i}.${key}`;
    setFieldErrors((prev) => (prev[errKey] ? { ...prev, [errKey]: undefined } : prev));
  };
  const addAddon = () => setForm((prev) => ({ ...prev, addons: [...prev.addons, { ...BLANK_ADDON }] }));
  /* ลบแถวกลางแล้วเลขแถวของข้อความเตือนเลื่อน — ล้างข้อความเตือนของอุปกรณ์ทิ้งทั้งชุด ไม่ให้ไปค้างผิดแถว */
  const removeAddon = (i) => {
    setForm((prev) => ({ ...prev, addons: prev.addons.filter((_, j) => j !== i) }));
    setFieldErrors((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([k]) => !k.startsWith('addons.'))));
  };

  /* ---------- หัตถการ: เพิ่ม/แก้/ลบทีละแถว (เหมือนอุปกรณ์เสริม แต่ไม่มีจำนวน) ---------- */
  const setProcedure = (i, key, value) => {
    setForm((prev) => ({
      ...prev,
      procedures: prev.procedures.map((p, j) => (j === i ? { ...p, [key]: value } : p)),
    }));
    const errKey = `procedures.${i}.${key}`;
    setFieldErrors((prev) => (prev[errKey] ? { ...prev, [errKey]: undefined } : prev));
  };
  const addProcedure = () => setForm((prev) => ({ ...prev, procedures: [...prev.procedures, { ...BLANK_PROCEDURE }] }));
  const removeProcedure = (i) => {
    setForm((prev) => ({ ...prev, procedures: prev.procedures.filter((_, j) => j !== i) }));
    setFieldErrors((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([k]) => !k.startsWith('procedures.'))));
  };
  const extrasTotal = addonsTotal(form.addons) + addonsTotal(form.procedures.map((p) => ({ ...p, quantity: 1 })));

  /* ---------- ต่อเคส: สรุปรอบก่อน · ราคาตามตารางวันนี้ · แบบกะ ---------- */
  const renewInvoices = renewInfo?.invoices ?? null;
  const renewDue = (renewInvoices ?? []).filter((v) => v.status === 'issued' && v.balance > 0);
  const renewDueTotal = Math.round(renewDue.reduce((s, v) => s + v.balance, 0) * 100) / 100;
  const renewDrafts = (renewInvoices ?? []).filter((v) => v.status === 'draft');
  /* ค่าใช้จ่ายเพิ่มเติม = ของที่ "เพิ่มหลังออกใบแพ็คเกจ" — รอบก่อนที่ยังไม่มีใบเลย อุปกรณ์จะไปอยู่ในใบแพ็คเกจตอนออกใบ
     (เกณฑ์เดียวกับ casesWithUnbilledExtras ฝั่ง server) ไม่งั้นจะชวนออกใบอุปกรณ์ล้วนทั้งที่ใบหลักยังไม่เกิด */
  const renewExtras = renewInfo?.extras?.items?.length && renewInvoices?.length ? renewInfo.extras : null;
  const renewNoInvoice = Array.isArray(renewInvoices) && renewInvoices.length === 0;
  // ปิดเคสรอบก่อน = ตรึงยอดค่าจ้าง · ยังไม่ปิดทั้งที่เลยวันสิ้นสุด เป็นงานค้างที่ต่อเคสแล้วมักถูกลืม
  const renewOverdue =
    renewSource && !TERMINAL_STATUSES.includes(renewSource.status) &&
    Boolean(renewSource.end_date) && renewSource.end_date < todayTH();
  const renewVisits = (renewInfo?.visits ?? []).filter((v) => v.status !== 'cancelled');
  const renewDone = renewVisits.filter((v) => v.state === 'done').length;

  /* ราคาในตารางวันนี้ของบริการที่เลือกอยู่ — ค่าบริการที่คัดลอกมาเป็นราคารอบก่อน ซึ่งอาจเป็นราคาเก่า
     หรือราคาที่ตกลงพิเศษไว้ จึงไม่ทับให้เอง แค่บอกว่าต่างกันแล้วให้กดเลือก (เลือกแพ็คเกจใหม่ = ใช้ราคาตารางอยู่แล้ว) */
  const unitListPrice = isPhysio
    ? selectedPhysio?.special_price != null ? selectedPhysio.special_price + (form.pkg_english ? physioEnglishFee : 0) : null
    : currentRate?.available && currentRate.customer_price != null
      ? (currentRate.net_price ?? currentRate.customer_price) + (form.pkg_english ? englishFee : 0)
      : null;
  const listPrice = unitListPrice == null ? null : timesQty(unitListPrice, qty);
  const priceDiffers = Boolean(renewFrom) && listPrice != null && form.fee !== '' && Number(form.fee) !== listPrice;

  /* ---------- เคสที่เริ่มก่อนเข้าระบบ: เพดาน · เหลือ · ยอดที่ต้องเก็บ (สรุปสดใต้กล่อง) ---------- */
  const carryUnit = isPhysio ? 'ครั้ง' : 'วัน';
  const carryCap = isPhysio
    ? (selectedPhysio?.sessions ? selectedPhysio.sessions * qty : null)
    : (selectedFormat?.days ? selectedFormat.days * qty : null);
  const carriedUsed = Number(form.carried_used || 0);
  const carryOver = carryCap != null && carriedUsed > carryCap;
  const feeNow = form.fee === '' ? listPrice : Number(form.fee);
  const prepaidNow = form.prepay_mode === 'full' ? feeNow ?? 0 : form.prepay_mode === 'partial' ? Number(form.carried_paid || 0) : 0;
  const dueNow = feeNow == null ? null : Math.max(0, Math.round((feeNow - prepaidNow) * 100) / 100);
  const carrySummary = form.joined_midway ? [
    pickedService && `แพ็กเกจเดิม: ${serviceText(form)}${isPhysio && selectedPhysio && !selectedPhysio.active ? ' (ปิดขายแล้ว)' : ''}`,
    carryCap != null && `ใช้ไปแล้ว ${carriedUsed} · เหลือ ${Math.max(0, carryCap - carriedUsed)} ${carryUnit}`,
    dueNow != null && (dueNow === 0 && prepaidNow > 0
      ? 'ลูกค้าชำระครบแล้ว — ไม่ออกใบแจ้งหนี้ (ยกเว้นมีอุปกรณ์/หัตถการเพิ่ม)'
      : `ต้องเก็บอีก ${formatBaht(dueNow)}`),
  ].filter(Boolean).join(' · ') : null;

  /* ช่องจำนวนที่ซื้อ — โชว์เมื่อเลือกแพ็ก/รูปแบบแล้ว (เคสเดิมที่ซื้อหลายแพ็กแต่ยังไม่โหลดตารางก็ยังเห็น) */
  const showQty = (isHomecare && Boolean(selectedFormat)) || (isPhysio && Boolean(selectedPhysio)) || qty > 1;
  const qtyUnit = isPhysio ? 'แพ็ก' : packUnit(selectedFormat?.category);
  /* สรุปสิ่งที่ได้เมื่อซื้อหลายแพ็ก — จำนวนวัน/ครั้งที่ลงนัดได้ อายุแพ็ก และราคาต่อแพ็ก × จำนวน */
  const qtyHint = (() => {
    if (qty <= 1) return null;
    const price = unitListPrice != null ? `ราคา ${formatBaht(unitListPrice)} × ${qty} = ${formatBaht(timesQty(unitListPrice, qty))}` : null;
    if (isPhysio && selectedPhysio) {
      return [
        `รวม ${selectedPhysio.sessions * qty} ครั้ง (${selectedPhysio.sessions} × ${qty})`,
        selectedPhysio.duration_months && `ใช้ได้ ${selectedPhysio.duration_months * qty} เดือน`,
        price,
      ].filter(Boolean).join(' · ');
    }
    if (isHomecare && selectedFormat) {
      return [
        selectedFormat.days ? `ลงกะได้รวม ${selectedFormat.days * qty} วัน (${selectedFormat.days} × ${qty})` : null,
        price,
      ].filter(Boolean).join(' · ');
    }
    return null;
  })();

  /* ลงกะได้เฉพาะคนที่อยู่ในเคส (กติกาเดียวกับหน้าลงกะ CaseVisits) — แบบกะของคนที่ไม่ได้ตามมาจึงลงให้ไม่ได้
     กะที่ไม่ระบุคน = ของผู้รับผิดชอบหลัก ลงได้เสมอ */
  const patterns = renewFrom ? shiftPatterns(renewInfo?.visits) : [];
  const patternUsable = (p) => !p.assigned_to || pickedStaff.includes(p.assigned_to);
  /* ไม่ลงกะย้อนหลัง — ต่อเคสช้า วันเริ่มรอบใหม่ (วันถัดจากรอบก่อนจบ) อาจผ่านไปแล้ว
     กะที่ลงในอดีตไม่มีใครไปทำ จะกลายเป็น "ขาดงาน" ทันที → ลงตั้งแต่วันนี้เป็นต้นไปเท่านั้น */
  const scheduleFrom = form.start_date && form.start_date < todayTH() ? todayTH() : form.start_date;
  const startsInPast = Boolean(form.start_date) && scheduleFrom !== form.start_date;
  const canSchedule = Boolean(scheduleFrom && form.end_date && form.end_date >= scheduleFrom);
  const patternsOn = canSchedule ? patterns.filter((p) => patternUsable(p) && patternsPicked.includes(p.key)) : [];
  const patternCount = (p) => countDaysInRange(scheduleFrom, form.end_date, p.weekdays);
  const patternShifts = patternsOn.reduce((n, p) => n + patternCount(p), 0);
  const patternDays = (p) =>
    p.weekdays.length === 7 ? 'ทุกวัน' : p.weekdays.map((d) => WEEKDAYS[d]).join(' ');
  const patternTime = (p) =>
    p.planned_start ? `${p.planned_start}${p.planned_end ? `–${p.planned_end}` : ''}` : 'ไม่ระบุเวลา';

  /** ซื้อขาด/หัตถการของรอบก่อน — รอบนี้มีอีกก็กดต่อทีละรายการ (ได้แถวที่แก้ได้เหมือนเพิ่มเอง · หัตถการได้ VN ใหม่) */
  function carryLeftover(i) {
    const { addons: rows, procedures: procs } = splitAddons([renewLeftover[i]], { keepVn: false });
    setForm((prev) => ({ ...prev, addons: [...prev.addons, ...rows], procedures: [...prev.procedures, ...procs] }));
    setRenewLeftover((prev) => prev.filter((_, j) => j !== i));
  }

  /** ค่าใช้จ่ายเพิ่มเติมของรอบก่อนที่ยังไม่ออกใบ — ออกเป็นใบร่างของรอบก่อน (ไม่ใช่ยกมารอบใหม่ ของนั้นใช้ในรอบก่อน) */
  async function issueRenewExtras() {
    setIssuingExtras(true);
    setError(null);
    try {
      const created = await api.createExtrasInvoice(renewFrom);
      toast(`ออกใบค่าใช้จ่ายเพิ่มเติม ${created.invoice_id} (ร่าง) ให้รอบก่อนแล้ว — ตรวจแล้วกดออกใบที่หน้าใบแจ้งหนี้`);
      setRenewInfo((prev) => ({
        ...prev,
        extras: { ...prev.extras, items: [], total: 0 },
        invoices: prev.invoices ? [created, ...prev.invoices] : prev.invoices,
      }));
    } catch (err) {
      setError(err.message);
    } finally {
      setIssuingExtras(false);
    }
  }

  /* หมวดที่คัดลอกจากรอบก่อน (ผู้ว่าจ้าง/ผู้รับการดูแล/อาการ/พิกัด) พับเป็นบรรทัดสรุปตอนต่อเคส — กด "แก้" แล้วกาง */
  const [unfolded, setUnfolded] = useState([]);
  const folded = (key) => Boolean(renewFrom) && !unfolded.includes(key);
  const unfold = (key) => setUnfolded((prev) => [...prev, key]);
  const clip = (text, n = 70) => (text && text.length > n ? `${text.slice(0, n)}…` : text);

  /** ข้อความเตือนใต้ช่อง — มาจาก details ของ zod ที่ server ส่งกลับมา
      ต้องมีคู่กับ aria-invalid เสมอ ไม่ใช้ขอบแดงสื่อความหมายอย่างเดียว (คนตาบอดสีจะไม่เห็น
      และขอบแดงก็ไม่ได้บอกว่าผิดตรงไหน) — ฟอร์มอื่นทำแบบนี้อยู่แล้ว ฟอร์มนี้ตกหล่นไป */
  const fieldError = (key) =>
    fieldErrors[key] ? <span className="field-error">{fieldErrors[key]}</span> : null;

  /** ออกจากหน้าโดยยังไม่บันทึก — ถามก่อน */
  const confirmLeave = async (e) => {
    if (!isDirty()) return;
    // ถามด้วยกล่องของระบบ (ไม่ใช่ confirm ของเบราว์เซอร์) — กันการเปลี่ยนหน้าไว้ก่อน ตอบ "ออก" ค่อยพาไปเอง
    e.preventDefault();
    const to = e.currentTarget.getAttribute('href');
    if (await ask(LEAVE_UNSAVED)) {
      navigate(to);
    }
  };

  /** ตั้งพิกัดลงฟอร์ม + เติมที่อยู่ให้ถ้าช่องที่อยู่ยังว่าง (ไม่ทับที่พิมพ์ไว้เอง) */
  function applyLocation(lat, lng, address) {
    setForm((prev) => ({
      ...prev,
      geo_lat: lat.toFixed(6),
      geo_lng: lng.toFixed(6),
      address: prev.address?.trim() ? prev.address : (address ?? prev.address),
    }));
    setResolvedAddress(address ?? null);
    setCandidates([]);
  }

  const looksLikeUrl = (s) => /^https?:\/\//i.test(s.trim());

  /**
   * ช่องเดียวรับได้ทั้งลิงก์และชื่อสถานที่:
   *   เป็นลิงก์  -> อ่านพิกัด/ที่อยู่จากลิงก์ (รองรับลิงก์ย่อจากปุ่มแชร์)
   *   เป็นข้อความ -> ค้นหาชื่อสถานที่ ได้หลายผลก็ให้เลือกจากรายการ
   */
  async function findLocation() {
    const q = locQuery.trim();
    if (!q) return;
    setFinding(true);
    setLocError(null);
    setCandidates([]);
    try {
      if (looksLikeUrl(q)) {
        const r = await api.resolveMapLink(q);
        applyLocation(r.lat, r.lng, r.address);
      } else {
        // มีพิกัดอยู่แล้ว (เคสเดิม หรือเพิ่งกด "ใช้ที่อยู่ด้านบน") -> ใช้เป็นจุดอ้างอิงให้ผลใกล้ตัวขึ้นก่อน
        const near = form.geo_lat !== '' && form.geo_lng !== ''
          ? { lat: Number(form.geo_lat), lng: Number(form.geo_lng) }
          : null;
        const { results } = await api.searchPlace(q, near);
        if (results.length === 0) setLocError(`ไม่พบสถานที่ที่ตรงกับ "${q}" — ลองพิมพ์ให้เจาะจงขึ้น หรือวางลิงก์ Google Maps`);
        else if (results.length === 1) applyLocation(results[0].lat, results[0].lng, results[0].formatted);
        else setCandidates(results);
      }
    } catch (e) {
      setLocError(e.message);
    } finally {
      setFinding(false);
    }
  }

  /**
   * ใช้ที่อยู่ที่กรอกไว้ด้านบนเป็นจุดตั้งต้น — ไม่ต้องพิมพ์ที่อยู่เดิมซ้ำอีกรอบในช่องค้นหา
   * ได้พิกัดคร่าวๆ ระดับถนน/ซอย แล้วค่อยลากหมุดในแผนที่ไปที่ประตูบ้านจริง
   * (บ้านในซอยส่วนใหญ่ไม่มีอยู่ในฐานข้อมูลสถานที่ของ Google การค้นด้วยชื่อจึงไม่มีทางเจอ)
   */
  async function useTypedAddress() {
    const addr = form.address?.trim();
    if (!addr) return;
    setFinding(true);
    setLocError(null);
    setCandidates([]);
    try {
      const r = await api.geocodeAddress(addr);
      applyLocation(r.lat, r.lng, r.formatted ?? addr);
    } catch (e) {
      setLocError(e.message);
    } finally {
      setFinding(false);
    }
  }

  /** ล้างพิกัดที่ตั้งไว้ — กลับไปไม่ตรวจระยะตอนเช็คอิน */
  const clearGeo = () => {
    setForm((prev) => ({ ...prev, geo_lat: '', geo_lng: '' }));
    setResolvedAddress(null);
    setCandidates([]);
    setLocQuery('');
    setLocError(null);
  };

  /** error รายช่องจาก API อื่น (ผู้รับบริการ/ผู้ว่าจ้าง) ใช้ชื่อช่องของตารางนั้น — แปลงเป็นชื่อช่องในฟอร์มนี้ ให้ขึ้นใต้ช่องได้ */
  const remapFields = (map) => (err) => {
    if (err.fields) err.fields = err.fields.map((f) => ({ ...f, field: map[f.field] ?? f.field }));
    throw err;
  };

  /**
   * ยังไม่ได้เลือกผู้รับบริการ = ผู้รับบริการรายใหม่ -> สร้างแฟ้ม (รหัส KN ที่กรอก) จากข้อมูลที่กรอก แล้วผูกกับผู้ว่าจ้าง (ถ้ามี)
   * เก็บ patient_id กลับเข้าฟอร์ม เผื่อบันทึกเคสพลาดแล้วกดใหม่ จะไม่สร้างผู้รับบริการซ้ำ
   */
  async function ensurePatient(payload) {
    if (payload.patient_id) return payload.patient_id;
    // รู้แค่ผู้ว่าจ้าง — ยังไม่มีชื่อให้สร้างแฟ้ม (server เติม "ยังไม่ระบุผู้รับบริการ" ให้เคส)
    if (!payload.client_name) return null;

    const patient = await api.createPatient({
      patient_id: form.patient_code,
      name: payload.client_name,
      gender: payload.patient_gender,
      age: payload.patient_age,
      weight_kg: payload.weight_kg,
      height_cm: payload.height_cm,
      medical_history: payload.medical_history,
      allergies: payload.allergies,
      food_allergies: payload.food_allergies,
      employer_relation: relation.trim() || null,
      address: payload.address,
      customer_id: payload.customer_id, // ผูกผู้ว่าจ้างตั้งแต่แรก (null ได้ถ้ายังไม่รู้ผู้จ่าย)
    }).catch(remapFields({ patient_id: 'patient_code', name: 'client_name' }));

    setForm((prev) => ({ ...prev, patient_id: patient.patient_id }));
    relationSaved.current = relation.trim(); // บันทึกไปพร้อมแฟ้มใหม่แล้ว
    return patient.patient_id;
  }

  /* เปลี่ยนแพ็คเกจของเคสที่มีอยู่แล้ว = ค่าบริการ/ค่าจ้าง/ใบแจ้งหนี้เปลี่ยนตามทั้งชุด
     ต้องให้เห็นก่อนว่าอะไรจะเปลี่ยนเป็นเท่าไร ไม่ใช่รู้ทีหลังจากใบที่ลูกค้าถืออยู่ */
  function handleSubmit(e) {
    e.preventDefault();
    if (serviceChanged) {
      setConfirmingService(true);
      return;
    }
    save();
  }

  /** บันทึกผู้ว่าจ้างรายใหม่เข้าตารางลูกค้า แล้วสลับเป็น "เลือกแล้ว" ทันที
      ถ้าขั้นต่อไปล้ม (เช่น เปิดเคสไม่ผ่าน) กดบันทึกซ้ำจะใช้ลูกค้าเดิม ไม่สร้างซ้ำ */
  /** ความสัมพันธ์ที่แก้ในฟอร์มนี้ → บันทึกกลับแฟ้มผู้รับบริการ (เคสบันทึกไปแล้ว พลาดตรงนี้แค่เตือน ไม่ล้มทั้งหน้า) */
  async function saveRelation(patientId) {
    if (!patientId || relation.trim() === relationSaved.current) return;
    try {
      await api.updatePatient(patientId, { employer_relation: relation.trim() || null });
      relationSaved.current = relation.trim();
    } catch (err) {
      toast(`บันทึกเคสแล้ว แต่บันทึกความสัมพันธ์กับผู้รับบริการไม่สำเร็จ: ${err.message}`);
    }
  }

  async function ensurePayer(payload) {
    if (!newPayer) return payload.customer_id;
    const created = await api.createCustomer({
      name: newPayer.name.trim(),
      phone: newPayer.phone.trim() || null,
      address: payload.address ?? null,
    }).catch(remapFields({ name: 'payer_name', phone: 'payer_phone' }));
    setPayerQuery('');
    setPayerPhone('');
    setPayer(created);
    setForm((prev) => ({ ...prev, customer_id: created.customer_id }));
    return created.customer_id;
  }

  async function save() {
    setConfirmingService(false);

    // กรอกเบอร์ผู้ว่าจ้างไว้แต่ไม่มีชื่อ — บันทึกผู้ว่าจ้างที่ไม่มีชื่อไม่ได้ ทักให้กรอกชื่อ ไม่ใช่ทิ้งเบอร์ไปเงียบๆ
    /* ความสัมพันธ์เก็บที่แฟ้มผู้รับบริการ — กรอกได้ทุกเมื่อ (ช่องอยู่ก่อนส่วนผู้รับบริการ) แต่ถ้าบันทึกโดยยังไม่มีผู้รับบริการเลย
       ค่านี้ไม่มีที่ให้เก็บ จะหายไปเงียบๆ — ทักให้กรอกชื่อผู้รับบริการก่อน หรือเว้นช่องนี้ไว้ */
    if (relation.trim() && !form.patient_id && !form.client_name.trim()) {
      setError('กรอกความสัมพันธ์กับผู้รับบริการไว้ แต่ยังไม่มีชื่อผู้รับบริการ — กรอกชื่อผู้รับบริการก่อน หรือเว้นช่องความสัมพันธ์ไว้');
      setFieldErrors((prev) => ({ ...prev, employer_relation: 'ต้องมีชื่อผู้รับบริการก่อน จึงจะบันทึกความสัมพันธ์ได้' }));
      formEl.current?.querySelector('[name="employer_relation"]')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }

    if (!form.customer_id && !payerQuery.trim() && payerPhone.trim()) {
      setError('กรอกเบอร์ผู้ว่าจ้างไว้แล้ว — กรุณากรอกชื่อผู้ว่าจ้างด้วย');
      setFieldErrors((prev) => ({ ...prev, payer_name: 'กรอกชื่อผู้ว่าจ้าง' }));
      formEl.current?.querySelector('[name="payer_name"]')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }

    // ต้องรู้อย่างน้อยหนึ่งคน: ผู้รับบริการ หรือผู้ว่าจ้าง (เคสที่ไม่มีทั้งคู่ไม่รู้ว่าจะดูแลใคร/เก็บเงินใคร)
    if (!form.client_name.trim() && !form.customer_id && !newPayer?.name.trim()) {
      setError('กรุณากรอกชื่อผู้รับบริการ หรือระบุผู้ว่าจ้างอย่างน้อยหนึ่งอย่าง');
      setFieldErrors((prev) => ({ ...prev, client_name: 'กรอกชื่อผู้รับบริการ หรือเลือก/เพิ่มผู้ว่าจ้างด้านบน' }));
      formEl.current?.querySelector('[name="client_name"]')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }

    /* ต้องสร้างแฟ้มผู้รับบริการใหม่ = ต้องมีรหัส KN ครบ (เปิดเคสใหม่ที่ไม่ได้เลือกผู้รับบริการเดิม
       หรือแก้เคสที่เพิ่งใส่ชื่อผู้รับบริการให้ครั้งแรก) — ทักก่อนยิง จะได้ไม่สร้างผู้ว่าจ้างไปครึ่งทาง */
    const needsCode = form.client_name.trim() && !form.patient_id && (!isEdit || !original?.client_name);
    if (needsCode && !isPatientCode(form.patient_code)) {
      setError('กรุณากรอกรหัสผู้รับบริการ (KN) สำหรับแฟ้มผู้รับบริการใหม่');
      setFieldErrors((prev) => ({ ...prev, patient_code: 'กรอกให้ครบ: KN + ปี พ.ศ. 2 หลัก + เลข 7 หลัก' }));
      formEl.current?.querySelector('[name="patient_code"]')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }

    /* ต่อเคสกายภาพ: แบบกะที่ติ๊กรวมกันเกินจำนวนครั้งของแพ็ก — หยุดก่อนเปิดเคส
       (ถ้าปล่อยไป แบบแรกจะลงจนเต็มแพ็ก แบบที่เหลือลงไม่ได้ ได้ตารางที่ไม่ตรงกับที่ตั้งใจ) */
    const physioCap = isPhysio && selectedPhysio?.sessions != null ? selectedPhysio.sessions * qty : null;
    if (renewFrom && physioCap != null && patternShifts > physioCap) {
      setError(`แบบกะที่ติ๊กไว้รวม ${patternShifts} ครั้ง เกินจำนวนครั้งของแพ็คเกจ (${physioCap} ครั้ง) — เอาติ๊กบางแบบออก หรือลดวันสิ้นสุด`);
      formEl.current?.querySelector('.renew-shifts')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }

    setSaving(true);
    setError(null);
    let equipmentCount = 0; // จำนวนแถวอุปกรณ์ที่ส่งไป — ใช้แยกข้อความเตือนของแถวหัตถการตอน server ทัก
    try {
      const payload = toPayload(form);
      payload.customer_id = await ensurePayer(payload);
      // รหัสแฟ้มใหม่ส่งไปที่ /patients (เปิดเคส) หรือแนบไปกับการแก้เคส (สร้างแฟ้มย้อนหลัง) เท่านั้น
      if (!(isEdit && needsCode)) delete payload.patient_code;
      // รหัสเคสไม่ต้องส่ง — server ตั้งจากรหัสผู้รับบริการ (KN) ของเคสเอง

      // เคสใหม่ต้องผูกแฟ้มผู้รับบริการเสมอ — เลือกไว้แล้วใช้เลย ไม่งั้นสร้างใหม่จากข้อมูลที่กรอก
      if (!isEdit) payload.patient_id = await ensurePatient(payload);

      // ไม่มีช่องชื่อเคสแล้ว — ตั้งชื่ออัตโนมัติจากบริการที่เลือก + ชื่อผู้รับบริการ (ใช้สำหรับค้นหา)
      const gradeName = needGrade ? matrix?.grades.find((g) => g.grade_id === selGradeId)?.name : null;
      const qtyPart = qty > 1 ? `× ${qty} ${isPhysio ? 'แพ็ก' : packUnit(selectedFormat?.category)}` : null;
      const serviceParts = isPhysio
        ? [selectedPhysio?.name, qtyPart]
        : [selectedFormat?.name, gradeName, qtyPart];
      // ยังไม่รู้ชื่อผู้รับบริการ = ใช้ชื่อผู้ว่าจ้างต่อท้ายแทน เคสจะได้ค้นเจอด้วยชื่อคนที่โทรมาจอง
      const who = payload.client_name || payer?.name || newPayer?.name?.trim() || null;
      payload.title = [...serviceParts, who].filter(Boolean).join(' · ') || who;

      // ฟิลด์เหล่านี้ย้ายไปเก็บที่แฟ้มผู้รับบริการแล้ว ไม่เก็บซ้ำในเคส (allergies/relation ไม่ใช่คอลัมน์ของเคสอยู่แล้ว)
      delete payload.allergies;
      delete payload.food_allergies;
      delete payload.weight_kg;
      delete payload.height_cm;

      /* คนที่ไม่เห็นค่าจ้างต้องไม่ "ส่งค่าจ้าง" ด้วย — ต้องถอดคีย์ทิ้ง ไม่ใช่ปล่อยให้เป็น null
         server แยกสองกรณีนี้ออกจากกัน: ไม่มีคีย์ = ไม่แตะของเดิม · ส่ง null = ตั้งใจล้างแล้วดึงจากแพ็คเกจใหม่
         หน้านี้ไม่มีช่องค่าจ้างให้คนกลุ่มนี้ตั้งแต่แรก ค่าที่ส่งไปจึงเป็นค่าว่างเสมอ
         ถ้าปล่อยผ่าน แค่ HR เข้ามาแก้หมายเหตุ ค่าจ้างที่ผู้จัดการตั้งทับไว้เองก็จะถูกดีดกลับเป็นเรทของแพ็คเกจ
         (หรือหายเป็น null เลยถ้าเคสนั้นไม่ได้เลือกแพ็คเกจไว้) — กติกาเดียวกับหน้าแพ็คเกจ/กายภาพ */
      if (!seePay) delete payload.staff_pay;

      /* ยอดยกมา: ไม่ติ๊กกลางทาง = 0 ทั้งชุด · "ชำระครบ" = ยอดเท่าค่าบริการ · "ยังไม่ชำระ" = 0 (server ล้างซ้ำให้อีกชั้น) */
      if (!payload.joined_midway) {
        Object.assign(payload, { joined_midway: false, carried_used: 0, carried_paid: 0, carried_staff_paid: 0 });
      } else if (form.prepay_mode === 'full') {
        payload.carried_paid = payload.fee ?? listPrice ?? 0;
      } else if (form.prepay_mode === 'none') {
        payload.carried_paid = 0;
      }
      delete payload.prepay_mode;
      if (!seePay) delete payload.carried_staff_paid; // ตัวเลขฝั่งต้นทุน — server ไม่รับจากคนที่ไม่เห็นค่าจ้าง

      // หัตถการต่อท้ายอุปกรณ์เสริมในรายการเดียวกัน — ข้อความเตือนของ addons.N เกินจำนวนอุปกรณ์ = แถวหัตถการ
      const equipment = addonsPayload(form.addons);
      equipmentCount = equipment.length;
      payload.addons = [...equipment, ...proceduresPayload(form.procedures)];
      delete payload.procedures;

      // ล้างสถานะ "ยังไม่บันทึก" ก่อนเปลี่ยนหน้า ไม่งั้น beforeunload จะเตือนทั้งที่บันทึกสำเร็จแล้ว
      initial.current = JSON.stringify(form);

      if (isEdit) {
        // การจับคู่พนักงานทำผ่านปุ่มใน popup เท่านั้น เพื่อไม่ให้สถานะเคสกับพนักงานขัดแย้งกัน
        const { assigned_to: _unused, ...rest } = payload;
        const updated = await api.updateCase(id, rest);
        await saveRelation(updated.patient_id);
        toast(
          updated.invoice_sync_failed
            ? "บันทึกเคสแล้ว แต่ใบร่างยังไม่อัปเดต กด 'รีเฟรชใบ' ในหน้าใบแจ้งหนี้ค่ะ"
            : updated.case_id !== id
            ? `บันทึกแล้ว · เปลี่ยนรหัสเคสเป็น ${caseCode(updated.case_id)}`
            : 'บันทึกการแก้ไขแล้ว',
        );
        navigate(`/cases?open=${updated.case_id}`); // เปลี่ยนรหัสแล้วเคสเดิมไม่มีอยู่ที่รหัสเก่า
      } else {
        if (renewFrom) payload.renewed_from = renewFrom;
        // ต่อเคส Homecare: ส่งรายการที่ติ๊กเสมอ (รวม [] = ไม่ย้ายเลย) — ไม่ส่ง server จะจองให้ทุกแพ็ก
        if (renewFrom && isHomecare && carryable.length) payload.carry_addons = carryIds;
        if (addonOf) payload.addon_of = addonOf;
        // ทิศทาง 1: เปิดกายภาพเป็นแพ็กเสริมของเคส Homecare ที่เดินอยู่ (เลือกไว้ในกล่องทัก) — server ตรวจคนเดียวกัน/สาย/สถานะ
        // แพ็กเสริมต้องมีแพ็คเกจ (server บังคับ) — ยังไม่เลือก = เปิดเป็นเคสแยกตามปกติ ไม่ให้ทั้งการเปิดเคสล้ม
        const linkedTo = offerLink && isPhysio && linkParent && form.physio_package_id ? linkParent : null;
        if (linkedTo) {
          payload.addon_of = linkedTo;
          payload.bill_with_parent = linkBill;
        }
        /* ต่อเคส: ทีมที่เลือกไว้ส่งไปกับการเปิดเคสเลย — ไม่ส่ง server จะพาทีมรอบก่อนมาทั้งหมด
           รวมคนที่ผู้ใช้เพิ่งกดนำออก (ส่ง [] = ไม่เอาใครมาเลย ซึ่งต่างจากไม่ส่ง) */
        if (renewTeamReady) payload.team = team.filter((x) => x !== payload.assigned_to);
        const created = await api.createCase(payload);
        await saveRelation(created.patient_id);
        // ทีมดูแลเคส (คนที่ 2 ขึ้นไป) — เพิ่มทีละคนหลังเคสเกิดแล้ว · เพิ่มไม่สำเร็จไม่ล้มทั้งการเปิดเคส แค่บอกให้เพิ่มเองในป๊อปอัป
        // ส่งทีมไปกับการเปิดเคสแล้ว (payload.team) ไม่ต้องเพิ่มซ้ำ
        const teamFailed = [];
        for (const empId of payload.team ? [] : team.filter((x) => x !== created.assigned_to)) {
          try {
            await api.addCaseTeam(created.case_id, empId);
          } catch {
            teamFailed.push(staffById(empId)?.first_name ?? empId);
          }
        }
        // ผลการเพิ่มทีมต่อท้ายข้อความเดียวกัน — toast สองอันติดกัน อันหลังจะทับอันแรกจนไม่เห็นว่าเพิ่มใครไม่สำเร็จ
        let teamNote = teamFailed.length
          ? ` · เพิ่ม ${teamFailed.join(', ')} เข้าทีมไม่สำเร็จ — เพิ่มอีกครั้งได้ที่ป๊อปอัปเคส`
          : '';

        /* แพ็กกายภาพเสริม — เคสกายภาพแยกของผู้รับบริการ/ผู้ว่าจ้างคนเดียวกับเคส Homecare ที่เพิ่งเกิด
           ใช้ patient_id/customer_id จากเคสที่สร้างแล้ว (แฟ้มใหม่เพิ่งได้รหัสตอนเปิดเคส) · ค่าจ้างไม่ส่ง = ใช้ของแพ็กเกจ
           ล้มไม่ล้มการเปิดเคส Homecare (เคสเกิดแล้ว) — บอกให้กดเพิ่มเองในป๊อปอัปเคส */
        if (wantPhysioAddon) {
          try {
            const copied = Object.fromEntries(ADDON_COPY.map((k) => [k, payload[k] ?? null]));
            const addon = await api.createCase({
              ...copied,
              patient_id: created.patient_id,
              customer_id: created.customer_id,
              service_kind: 'physio',
              physio_package_id: addonPkg.physio_package_id,
              fee: physioAddon.fee === '' ? null : Number(physioAddon.fee),
              start_date: physioAddon.start_date || null,
              title: [addonPkg.name, who].filter(Boolean).join(' · '),
              addon_of: created.case_id,
              bill_with_parent: physioAddon.bill_with_parent,
            });
            // ขอรวมใบแต่ใบ Homecare รับบรรทัดเพิ่มไม่ได้ = server ออกใบแยกให้แทน — บอกตามที่เกิดจริง
            const billing = addon.billed_with_parent
              ? 'เก็บเงินรวมในใบแจ้งหนี้ของ Homecare'
              : physioAddon.bill_with_parent
              ? 'รวมใบไม่ได้ ระบบออกใบแจ้งหนี้แยกให้แทน'
              : 'ใบแจ้งหนี้แยก';
            teamNote += ` · เพิ่มแพ็กกายภาพ ${addonPkg.name} แล้ว (${billing}) — ลงนัดได้จากหัวข้อ "แพ็กกายภาพเสริม"`;
          } catch (err) {
            teamNote += ` · เพิ่มแพ็กกายภาพไม่สำเร็จ (${err.message}) — กด "+ เพิ่มแพ็กกายภาพ" ในป๊อปอัปเคสอีกครั้ง`;
          }
        }

        // ทิศทาง 1: บอกผลการผูก/การเก็บเงินตามที่เกิดจริง (ขอรวมใบแต่ใบ Homecare รับไม่ได้ = server ออกใบแยกให้)
        if (linkedTo) {
          teamNote += ` · เปิดเป็นแพ็กเสริมของเคส Homecare ${caseCode(linkedTo)} แล้ว (${
            created.billed_with_parent ? 'เก็บเงินรวมในใบแจ้งหนี้ของ Homecare'
              : linkBill ? 'รวมใบไม่ได้ ระบบออกใบแจ้งหนี้แยกให้แทน' : 'ใบแจ้งหนี้แยก'})`;
        }

        /* ทิศทาง 2: เคสกายภาพที่เปิดแยกไว้ก่อน (ติ๊กไว้ในกล่องทัก) → ผูกเป็นแพ็กเสริมของเคส Homecare ที่เพิ่งเกิด
           ผูกไม่สำเร็จไม่ล้มการเปิดเคส — บอกให้กดผูกเองในป๊อปอัป (ปุ่ม "ผูกเข้าเคสนี้") */
        if (offerLink && isHomecare && orphansToLink.length > 0) {
          const linkFailed = [];
          for (const c of orphansToLink) {
            try {
              await api.linkAddon(c.case_id, created.case_id);
            } catch {
              linkFailed.push(caseLabel(c));
            }
          }
          const linked = orphansToLink.length - linkFailed.length;
          if (linked > 0) teamNote += ` · ผูกเคสกายภาพเดิม ${linked} เคสเป็นแพ็กเสริมแล้ว`;
          if (linkFailed.length) teamNote += ` · ผูก ${linkFailed.join(', ')} ไม่สำเร็จ — กด "ผูกเข้าเคสนี้" ในป๊อปอัปเคส`;
        }

        /* ต่อเคส: ลงกะตามแบบรอบก่อนที่ติ๊กไว้ — ทีละแบบผ่านเส้นลงกะหลายวันตัวเดิม (ข้ามกะซ้ำ/เตือนชนให้เอง)
           ลงไม่สำเร็จไม่ล้มการต่อเคส เคสเกิดแล้ว แค่บอกว่าแบบไหนต้องไปลงเองที่หน้าเคส */
        if (renewFrom && patternsOn.length > 0) {
          let added = 0;
          let clashes = 0;
          const failed = [];
          for (const p of patternsOn) {
            try {
              const r = await api.addVisits(created.case_id, {
                from: scheduleFrom,
                to: payload.end_date,
                weekdays: p.weekdays,
                assigned_to: p.assigned_to,
                planned_start: p.planned_start,
                planned_end: p.planned_end,
              });
              added += r.added;
              clashes += r.conflicts?.length ?? 0;
            } catch {
              failed.push(`${patternDays(p)} ${patternTime(p)}`);
            }
          }
          teamNote += ` · ลงกะตามแบบรอบก่อน ${added} กะ`;
          if (clashes > 0) teamNote += ` (ชนกับงานอื่นของพนักงาน ${clashes} กะ — ตรวจที่หน้าเคส)`;
          if (failed.length) teamNote += ` · ลงกะแบบ ${failed.join(', ')} ไม่สำเร็จ — ลงเองที่หน้าเคส`;
        }
        toast(
          (created.invoice_draft_created === false
            ? `เปิดเคส ${caseCode(created.case_id)} แล้ว แต่ใบร่างยังไม่เกิด กรุณาไปหน้าใบแจ้งหนี้แล้วกด "สร้างใบร่าง" ค่ะ`
            : addonOf
            ? `เพิ่มแพ็กกายภาพแล้ว · เปิดเป็นเคสกายภาพแยกของ ${caseCode(created.case_id)} พร้อมใบแจ้งหนี้ (ร่าง) ของแพ็กนี้ — ลงนัดต่อได้เลย`
            : linkedTo
            ? `เปิดเคสกายภาพ ${caseCode(created.case_id)} แล้ว` // รายละเอียดการผูก/ใบแจ้งหนี้อยู่ใน teamNote
            : renewFrom
            ? `ต่อเคสเป็น ${caseCode(created.case_id)} (รอบที่ ${created.round_no}) แล้ว · ระบบออกใบแจ้งหนี้ (ร่าง) ของรอบนี้ให้เรียบร้อย`
            : `เปิดเคส ${caseCode(created.case_id)} แล้ว · ระบบออกใบแจ้งหนี้ (ร่าง) ให้เรียบร้อย`) + teamNote,
        );
        // เด้งกลับรายการพร้อมเปิดเคสที่เพิ่งสร้าง — เห็นผลทันทีและกดจับคู่พนักงานต่อได้เลย
        // เลือกส่งพาร์ทเนอร์ไว้ = เปิดตารางลงนัดของเคสให้เลย โดยเลือกบริษัทนั้นไว้แล้ว (CaseListPage ?partner=)
        navigate(`/cases?open=${created.case_id}${sendTo ? `&partner=${sendTo.partner_id}` : ''}`);
      }
    } catch (err) {
      setError(err.message);

      // zod บอกมาเป็นรายช่อง — เอาไปแปะใต้ช่องที่ผิด แล้วเลื่อนไปหาช่องแรกให้เลย
      if (err.fields) {
        const fieldOf = (field) => {
          const m = /^addons\.(\d+)\.(.+)$/.exec(field);
          return m && Number(m[1]) >= equipmentCount ? `procedures.${Number(m[1]) - equipmentCount}.${m[2]}` : field;
        };
        setFieldErrors(Object.fromEntries(err.fields.map((f) => [fieldOf(f.field), f.message])));
        const first = fieldOf(err.fields[0]?.field ?? '');
        // ต่อเคส: ช่องที่ผิดอาจอยู่ในหมวดที่พับไว้ — กางทุกหมวดก่อน แล้วรอให้วาดเสร็จค่อยเลื่อนไปหา
        if (renewFrom) setUnfolded(['payer', 'patient', 'assess', 'geo']);
        setTimeout(() => {
          formEl.current?.querySelector(`[name="${first}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }, 0);
      }
      setSaving(false);
    }
  }

  return (
    <>
      {/* ดีไซน์ v2 (23 พ.ย. 2569): หัวหน้าแสดงชื่อหน้า (.ops-head) · หัวข้อในฟอร์มมีเลขลำดับ (CSS counter) · แถบปุ่มล่างชิดขวา */}
      <header className="page-head ops-head casef-head">
        <div>
          <h1>{isEdit ? `แก้ไขเคส ${caseCode(id)}` : renewFrom ? `ต่อเคส ${caseCode(renewFrom)}` : addonOf ? `เพิ่มแพ็กกายภาพ · เคส Homecare ${caseCode(addonOf)}` : 'เปิดเคสใหม่'}</h1>
          {addonOf && (
            <p className="muted">
              เปิดเป็นเคสกายภาพแยกของผู้รับบริการคนเดิม{addonParent ? ` (${addonParent.client_name})` : ''} — ใบแจ้งหนี้ นัด และค่าจ้างแยกจาก Homecare
              {' '}· คัดลอกผู้ว่าจ้าง/ผู้รับบริการ/ที่อยู่มาแล้ว เหลือเลือกแพ็คเกจ วันเริ่ม และนักกายภาพ
            </p>
          )}
          {!isEdit && !renewFrom && !addonOf && <p className="muted">รหัสเคส = รหัสผู้รับบริการ (KN) · ระบบออกใบแจ้งหนี้ (ร่าง) ให้หลังบันทึก</p>}
          {renewFrom && (
            <p className="muted">
              รอบที่ {(renewSource?.round_no ?? 1) + 1} — ตรวจวันที่ ราคา รายการคิดเงินเพิ่ม พนักงาน และกะ ก่อนบันทึก
              {' '}· ข้อมูลผู้ว่าจ้าง/ผู้รับการดูแล/ที่อยู่คัดลอกจากรอบก่อนแล้ว (กด "แก้" ถ้าเปลี่ยน)
              {' '}· ระบบออกใบแจ้งหนี้ (ร่าง) ของรอบนี้ให้
            </p>
          )}
        </div>
        {/* ไม่มีปุ่มยกเลิกตรงนี้ — แถบล่างเป็น sticky ติดขอบจอตลอด ปุ่มยกเลิกที่นั่นกดถึงได้เสมอ
            มีสองที่ทำหน้าที่เดียวกันคือให้คนต้องเลือกโดยไม่จำเป็น และบนมือถือมันกินไปทั้งบรรทัด */}
      </header>

      {error && <pre className="error">{error}</pre>}

      {/* โหลดข้อมูลประกอบไม่สำเร็จ — ต้องรู้ก่อนกรอก ไม่ใช่มาเจอตอนช่องว่างเปล่า (ตรวจรอบ 20) */}
      {loadFailed.length > 0 && (
        <div className="notice stale-notice">
          <p>
            <b>โหลดข้อมูลบางส่วนไม่สำเร็จ:</b> {loadFailed.join(' · ')}
            <br />
            ช่องที่เกี่ยวข้องจะว่างหรือเลือกไม่ได้ — <b>ยังไม่ต้องเปิดเคส</b> ให้โหลดหน้านี้ใหม่ก่อน
            ถ้ายังไม่หาย แปลว่าระบบขัดข้องอยู่ ไม่ใช่ว่าไม่มีข้อมูล
          </p>
          <button type="button" className="btn" onClick={() => window.location.reload()}>
            โหลดหน้านี้ใหม่
          </button>
        </div>
      )}

      <form className="card form casef-form" ref={formEl} onSubmit={handleSubmit}>
        {/* ต่อเคส: สรุปรอบก่อน (อ่านอย่างเดียว) — เรื่องที่ค้างจากรอบก่อนต้องเห็นก่อนต่อ ไม่ใช่รู้ทีหลัง
            เตือนอย่างเดียว ไม่กันการต่อ: ลูกค้าค้างชำระก็ยังต่อบริการได้ แต่คนต่อต้องรู้ตัว */}
        {renewSource && (
          <section className="renew-summary" aria-labelledby="renew-summary-title">
            <h2 id="renew-summary-title">
              รอบก่อน · <Link className="link mono" to={`/cases?open=${renewSource.case_id}`}>{caseCode(renewSource.case_id)}</Link>
              {' '}รอบที่ {renewSource.round_no ?? 1}
            </h2>
            <dl className="renew-facts">
              <div><dt>วันที่</dt><dd>{renewSource.start_date || '—'} ถึง {renewSource.end_date || 'ไม่ระบุ'}</dd></div>
              <div><dt>บริการ</dt><dd>{serviceText(renewSource)}</dd></div>
              <div><dt>ค่าบริการ</dt><dd>{moneyText(renewSource.fee)}</dd></div>
              <div><dt>สถานะ</dt><dd>{CASE_STATUS_LABELS[renewSource.status] ?? renewSource.status}</dd></div>
              <div>
                <dt>กะ</dt>
                <dd>{renewInfo?.visits ? `ไปแล้ว ${renewDone} จาก ${renewVisits.length} กะ` : renewInfo ? 'โหลดไม่สำเร็จ' : '…'}</dd>
              </div>
              <div>
                <dt>ใบแจ้งหนี้</dt>
                <dd>
                  {!renewInfo ? '…' : renewInvoices == null ? 'โหลดไม่สำเร็จ' : renewInvoices.length === 0 ? 'ยังไม่มีใบ' : (
                    renewInvoices.map((v, i) => (
                      <span key={v.invoice_id}>
                        {i > 0 && ' · '}
                        <Link className="link mono" to={`/invoices?open=${v.invoice_id}`}>{v.invoice_id}</Link>
                        {' '}{INVOICE_STATUS_LABELS[v.status] ?? v.status}
                        {v.status === 'issued' && v.balance > 0 && ` ค้าง ${formatBaht(v.balance)}`}
                      </span>
                    ))
                  )}
                </dd>
              </div>
            </dl>
            {renewOverdue && (
              <p className="notice">
                <LineIcon name="alert" className="text-ico" />รอบก่อนเลยวันสิ้นสุดแล้วแต่ยังไม่ได้ปิดเคส — ค่าจ้างยังไม่ถูกตรึง
                {' '}<Link className="link" to={`/cases?open=${renewSource.case_id}`}>ปิดเคสรอบก่อน</Link> ได้ที่ป๊อปอัปเคส (ต่อเคสก่อนหรือหลังก็ได้)
              </p>
            )}
            {renewDue.length > 0 && (
              <p className="notice">
                <LineIcon name="alert" className="text-ico" />รอบก่อนยังค้างชำระ <strong>{formatBaht(renewDueTotal)}</strong>
                {' '}({renewDue.map((v) => v.invoice_id).join(', ')}) — ต่อเคสได้ แต่ควรตามเก็บด้วย
              </p>
            )}
            {renewNoInvoice && (
              <p className="notice">
                <LineIcon name="alert" className="text-ico" />รอบก่อนยังไม่มีใบแจ้งหนี้เลย — ออกใบให้รอบก่อนที่หน้าใบแจ้งหนี้ด้วย
                {' '}(ใบของรอบนี้แยกกัน ไม่ได้เก็บแทนรอบก่อน)
              </p>
            )}
            {renewDrafts.length > 0 && (
              <p className="notice">
                <LineIcon name="alert" className="text-ico" />ใบ {renewDrafts.map((v) => v.invoice_id).join(', ')} ของรอบก่อนยังเป็นใบร่าง
                {' '}— ยังไม่ได้ส่งให้ลูกค้า
              </p>
            )}
            {renewExtras && (
              <div className="notice renew-extras">
                <p>
                  <LineIcon name="alert" className="text-ico" />รอบก่อนมีค่าใช้จ่ายเพิ่มเติมที่ยังไม่ได้ออกใบ
                  {' '}<strong>{formatBaht(renewExtras.total)}</strong>
                  {' '}({renewExtras.items.map((a) => a.name).join(', ')}) — เป็นของรอบก่อน ออกใบที่รอบก่อน ไม่ใช่ยกมารอบนี้
                </p>
                <button type="button" className="btn" disabled={issuingExtras} onClick={issueRenewExtras}>
                  {issuingExtras ? 'กำลังออกใบ…' : 'ออกใบค่าใช้จ่ายเพิ่มเติม'}
                </button>
              </div>
            )}
          </section>
        )}

        {/* ผู้ว่าจ้าง (ผู้จ่ายเงิน) อยู่บนสุด — ต้องเห็นตั้งแต่แรกว่าเคสนี้ผูกกับลูกค้ารายไหน
            เลือกผู้รับบริการที่ผูกลูกค้าไว้แล้ว ผู้ว่าจ้างจะเด้งมาที่นี่เอง
            โหมดแก้ไข: ถ้าเคสยังไม่มีผู้ว่าจ้าง ให้ค้นหา/เพิ่มลูกค้าเจ้าของเคสได้ที่นี่ (บันทึกแล้วใบแจ้งหนี้จะตามให้เอง) */}
        {folded('payer') ? (
          <CopiedRow
            title="ผู้ว่าจ้าง"
            summary={[payer?.name ?? 'ไม่ผูกผู้ว่าจ้าง', relation.trim() && `เป็น${relation.trim()}ของผู้รับบริการ`].filter(Boolean).join(' · ')}
            onOpen={() => unfold('payer')}
          />
        ) : (<>
        <h2>ผู้ว่าจ้าง</h2>
        <div className="customer-picker">
          {payer ? (
            <div className="picked-customer">
              <div>
                <strong>ผู้ว่าจ้าง: {payer.name}</strong>
                <p className="muted"><span className="mono">{payer.customer_id}</span></p>
              </div>
              <button type="button" className="btn" onClick={unpickPayer}>เปลี่ยน / ไม่ผูก</button>
            </div>
          ) : (
            /* กรอกชื่อ/เบอร์ผู้ว่าจ้างได้เลย — ไม่เลือกจากรายการ = บันทึกเป็นผู้ว่าจ้างรายใหม่ตอนกดบันทึกเคส
               รายชื่อที่มีอยู่แล้วโผล่ใต้ช่องชื่อ ให้กดเลือกแทนได้ (กันสร้างคนเดิมซ้ำ) */
            <div className="grid payer-grid">
              <label>
                ชื่อผู้ว่าจ้าง — ไม่บังคับ
                <input
                  name="payer_name"
                  value={payerQuery}
                  aria-invalid={fieldErrors.payer_name ? true : undefined}
                  autoComplete="off"
                  onChange={(e) => {
                    setPayerQuery(e.target.value);
                    setFieldErrors((prev) => (prev.client_name || prev.payer_name ? { ...prev, client_name: undefined, payer_name: undefined } : prev));
                  }}
                />
                {fieldError('payer_name')}
                {payerMatches.length > 0 && (
                  <>
                    <span className="form-hint muted">มีในระบบแล้ว? กดเลือกด้านล่าง — ไม่เลือกจะบันทึกเป็นผู้ว่าจ้างรายใหม่</span>
                    <ul className="customer-results">
                      {payerMatches.map((c) => (
                        <li key={c.customer_id}>
                          <button type="button" onClick={() => pickPayer(c)}>
                            <strong>{c.name}</strong>
                            <span className="muted">
                              <span className="mono">{c.customer_id}</span>
                              {c.phone && ` · ${formatPhone(c.phone)}`}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </label>
              <label>
                เบอร์โทรผู้ว่าจ้าง
                <input
                  name="payer_phone"
                  type="tel"
                  inputMode="tel"
                  value={payerPhone}
                  aria-invalid={fieldErrors.payer_phone ? true : undefined}
                  onChange={(e) => {
                    setPayerPhone(formatPhoneInput(e.target.value));
                    setFieldErrors((prev) => (prev.payer_phone ? { ...prev, payer_phone: undefined } : prev));
                  }}
                />
                {fieldError('payer_phone')}
              </label>
            </div>
          )}
          {/* เก็บที่แฟ้มผู้รับบริการ — ยังไม่มีผู้รับบริการ (รู้แค่ผู้ว่าจ้าง) ก็ยังไม่มีที่ให้เก็บ */}
          <div className="grid payer-grid payer-relation">
            <label>
              ความสัมพันธ์กับผู้รับบริการ
              <input
                name="employer_relation"
                value={relation}
                aria-invalid={fieldErrors.employer_relation ? true : undefined}
                onChange={(e) => {
                  setRelation(e.target.value);
                  setFieldErrors((prev) => (prev.employer_relation ? { ...prev, employer_relation: undefined } : prev));
                }}
              />
              {fieldError('employer_relation')}
            </label>
          </div>
        </div>
        </>)}

        <h2>รายละเอียดเคส</h2>
        <div className="grid">
          {/* ไม่มีช่องประเภทเคสแล้ว — server ตั้งให้เองจากประเภทบริการ (ใช้เลือกแบบบันทึกของพนักงาน) */}
          {serviceLocked && (
            <p className="form-hint muted span-2">
              <LineIcon name="alert" className="text-ico" />เคสนี้ปิดหรือยกเลิกไปแล้ว จึงเปลี่ยนแพ็คเกจไม่ได้
              — ต้องเปิดเคสใหม่ก่อน (แก้ข้อมูลอื่นได้ตามปกติ)
            </p>
          )}
          <label>ประเภทบริการ
            {/* แพ็กกายภาพเสริมของเคส Homecare = สายกายภาพเท่านั้น (server ก็กัน) */}
            <SearchSelect value={form.service_kind} disabled={serviceLocked || Boolean(addonOf)} onChange={(e) => changeKind(e.target.value)}>
              <option value="">— ไม่ระบุ —</option>
              {Object.entries(SERVICE_KIND_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </SearchSelect>
          </label>

          {isHomecare && (
          <label>รูปแบบบริการ
            <SearchSelect value={form.pkg_format_id} disabled={serviceLocked} onChange={(e) => applySelection({ pkg_format_id: e.target.value })}>
              <option value="">— ไม่ระบุ —</option>
              {formatGroups.map((g) => (
                <optgroup key={g.label} label={g.label}>
                  {g.items.map((f) => <option key={f.format_id} value={f.format_id}>{f.name}</option>)}
                </optgroup>
              ))}
            </SearchSelect>
          </label>
          )}

          {isPhysio && (
            <label>แพ็คเกจกายภาพบำบัด
              <SearchSelect value={form.physio_package_id} disabled={serviceLocked} onChange={(e) => applyPhysio(e.target.value)}>
                <option value="">— เลือกแพ็คเกจ —</option>
                {physioOptions.map((p) => (
                  <option key={p.physio_package_id} value={p.physio_package_id}>
                    {p.code ? `${p.code} · ` : ''}{p.name} · {p.sessions} ครั้ง
                    {p.duration_months ? ` · ${p.duration_months} เดือน` : ''}
                    {` · ${formatBaht(p.special_price)}`}
                    {p.active ? '' : ' (ปิดขายแล้ว)'}
                  </option>
                ))}
              </SearchSelect>
            </label>
          )}

          {isHomecare && needGrade && (
            <label>เกรด
              <SearchSelect value={form.pkg_grade_id} disabled={serviceLocked} onChange={(e) => applySelection({ pkg_grade_id: e.target.value })}>
                <option value="">— เลือกเกรด —</option>
                {matrix.grades.map((g) => <option key={g.grade_id} value={g.grade_id}>{g.name}</option>)}
              </SearchSelect>
            </label>
          )}
          {isHomecare && (
          <label>ระดับพนักงาน
            <SearchSelect
              value={form.pkg_staff_tier}
              onChange={(e) => applySelection({ pkg_staff_tier: e.target.value })}
              disabled={serviceLocked || !selectedFormat || (needGrade && !selGradeId)}
            >
              <option value="">— เลือกระดับ —</option>
              {TIERS.map((t) => {
                const r = selectedFormat && (!needGrade || selGradeId)
                  ? lookupRate(selectedFormat.format_id, effectiveGrade, t)
                  : null;
                const off = r && !r.available;
                return (
                  <option key={t} value={t} disabled={off}>
                    {t}
                    {r && r.available && r.customer_price != null ? ` · ${formatBaht(r.customer_price)}` : ''}
                    {off ? ' (ให้บริการไม่ได้)' : ''}
                  </option>
                );
              })}
            </SearchSelect>
          </label>
          )}
          {/* จำนวนที่ซื้อ (17 พ.ย. 2569) — รายเดือน 24 ชม. แต่ซื้อ 2 เดือน · รายสัปดาห์ซื้อ 2 สัปดาห์ · แพ็กกายภาพซื้อ 2 แพ็ก
              ค่าบริการ/ค่าจ้าง/วันสิ้นสุดปรับให้ · ลงกะ/นัดได้ตามจำนวนรวม (server คูณเพดานให้) */}
          {showQty && (
            <label>จำนวนที่ซื้อ ({qtyUnit})
              <input
                type="number" min="1" step="1" inputMode="numeric"
                name="pkg_quantity"
                value={form.pkg_quantity}
                disabled={serviceLocked}
                aria-invalid={fieldErrors.pkg_quantity ? true : undefined}
                onChange={(e) => changeQty(e.target.value)}
              />
              {fieldError('pkg_quantity')}
            </label>
          )}
          {showQty && qtyHint && (
            <p className="form-hint muted">{qtyHint}</p>
          )}
          {/* เต็มแถว — ไม่งั้นช่องถัดไป (วันเริ่ม) ขึ้นมาแทรกคอลัมน์ที่เหลือข้างกล่องติ๊กบนจอสามคอลัมน์ */}
          {isHomecare && englishFee > 0 && (
            <label className="checkbox-row full-row">
              <input
                type="checkbox"
                checked={Boolean(form.pkg_english)}
                disabled={serviceLocked}
                onChange={(e) => toggleEnglish(e.target.checked)}
              />
              ภาษาอังกฤษ (+{formatBaht(englishFee)}{{ monthly: '/เดือน', weekly: '/สัปดาห์' }[selectedFormat.category] ?? '/วัน'})
            </label>
          )}
          {/* กายภาพ: ค่าภาษาตั้งรายแพ็คเกจ (หน้าแพ็คเกจกายภาพบำบัด) — แพ็คที่ไม่ได้ตั้ง = ไม่มีกล่องติ๊ก */}
          {isPhysio && physioEnglishFee > 0 && (
            <label className="checkbox-row full-row">
              <input
                type="checkbox"
                checked={Boolean(form.pkg_english)}
                disabled={serviceLocked}
                onChange={(e) => toggleEnglish(e.target.checked)}
              />
              ภาษาอังกฤษ (+{formatBaht(physioEnglishFee)}/แพ็คเกจ)
            </label>
          )}
          {isPhysio && selectedPhysio && (
            <p className="form-hint muted">
              ราคาพิเศษ <strong>{formatBaht(selectedPhysio.special_price)}</strong>
              {selectedPhysio.original_price != null && ` · จากราคาเดิม ${formatBaht(selectedPhysio.original_price)}`}
              {selectedPhysio.avg_per_session != null && ` · ตกเฉลี่ย ${formatBaht(selectedPhysio.avg_per_session)}/ครั้ง`}
              {seePay && selectedPhysio.staff_pay != null && ` · ค่าตอบแทนพนักงาน ${formatBaht(selectedPhysio.staff_pay)}`}
              {seePay && selectedPhysio.margin != null && ` · ส่วนต่าง ${selectedPhysio.margin}%`}
              {' '}— เติมลงช่องด้านล่างให้แล้ว แก้ทับได้
            </p>
          )}
          {serviceChanged && (
            <p className="notice span-2">
              <LineIcon name="alert" className="text-ico" />เปลี่ยนบริการจาก <strong>{serviceText(original)}</strong>
              {' '}เป็น <strong>{serviceText(form)}</strong> — ค่าบริการ{seePay ? ' ค่าจ้างพนักงาน' : ''}และใบแจ้งหนี้จะเปลี่ยนตาม
              {' '}(จะให้ตรวจอีกครั้งก่อนบันทึก)
              {assigneeMismatch && (
                <>
                  <br />ผู้รับผิดชอบปัจจุบัน <strong>{assignee.first_name} {assignee.last_name}</strong>
                  {' '}({POSITION_LABELS[assignee.position]}) ไม่ตรงกับตำแหน่งที่บริการใหม่ต้องการ
                  {' '}({wantedPositions.map((p) => POSITION_LABELS[p]).join('/')}) — เปลี่ยนผู้รับผิดชอบได้ที่หน้าเคสหลังบันทึก
                </>
              )}
            </p>
          )}
          {/* กรอกวันเริ่มแล้ววันสิ้นสุดตั้งให้ตามจำนวนวันของรูปแบบบริการ (รายวัน 1 · รายสัปดาห์ 7 · รายเดือน 30)
              แก้วันสิ้นสุดทับเองได้ · สายกายภาพ/ยังไม่เลือกรูปแบบ = ไม่ตั้งให้ */}
          <label>วันเริ่ม
            <DateInput
              {...field('start_date')}
              onChange={(e) => {
                const start = e.target.value;
                setForm((prev) => {
                  const fmt = prev.service_kind === 'homecare'
                    ? matrix?.formats.find((f) => f.format_id === Number(prev.pkg_format_id))
                    : null;
                  return { ...prev, start_date: start, end_date: endDateFor(start, fmt?.category, prev.pkg_quantity) ?? prev.end_date };
                });
                setFieldErrors((prev) => (prev.start_date ? { ...prev, start_date: undefined } : prev));
              }}
            />
            {fieldError('start_date')}
          </label>
          <label>วันสิ้นสุด (ถ้ามี)<DateInput {...field('end_date')} />{fieldError('end_date')}</label>
          <label>ค่าบริการที่ได้รับ (บาท)
            <input type="number" min="0" step="0.01" {...field('fee')} />
            {fieldError('fee')}
          </label>
          {priceDiffers && (
            <p className="form-hint muted span-2">
              ใช้ราคารอบก่อน <strong>{moneyText(form.fee)}</strong> — ราคาในตารางตอนนี้คือ{' '}
              <strong>{formatBaht(listPrice)}</strong>{' '}
              <button
                type="button"
                className="inline-link"
                onClick={() => setForm((prev) => ({ ...prev, fee: String(listPrice) }))}
              >
                ใช้ราคาปัจจุบัน
              </button>
            </p>
          )}

          {/* ยอดที่พนักงานจะเห็นเป็นรายได้ของตัวเองเมื่อปิดเคส — ดึงจากแพ็คเกจให้ แก้ทับได้
              เห็นเฉพาะผู้จัดการ · คนอื่นเปิดเคสได้ตามปกติแล้ว server เติมค่าจ้างจากเรท/แพ็คเกจให้เอง
              (payFromService ใน cases/repo.js) — ไม่ใช่ปล่อยว่างจนพนักงานเห็น "ยังไม่ระบุค่าจ้าง" */}
          {seePay && (
            <label>ค่าจ้างพนักงาน (บาท)
              <input
                type="number" min="0" step="0.01"
                placeholder={packagePay != null ? String(packagePay) : undefined}
                {...field('staff_pay')}
              />
              {fieldError('staff_pay')}
            </label>
          )}

          {/* เลือกบริการแล้วแต่แพ็คเกจไม่มีค่าตอบแทน = ดึงมาให้ไม่ได้ ต้องบอกว่าไปตั้งที่ไหน
              ไม่งั้นจะเข้าใจว่าระบบพัง แล้วปล่อยว่างจนพนักงานเห็น "ยังไม่ระบุค่าจ้าง" ตอนปิดเคส */}
          {seePay && pickedService && packagePay == null && (
            <p className="form-hint muted">
              <LineIcon name="alert" className="text-ico" />{isPhysio ? 'แพ็คเกจกายภาพบำบัด' : 'เรทที่เลือก'}นี้ยังไม่ได้ตั้งค่าตอบแทนพนักงานในระบบ —
              กรอกเองในช่องด้านบนได้ หรือไปตั้งที่หน้า
              <Link className="link" to={isPhysio ? '/physio-packages' : '/packages'}>
                {isPhysio ? ' แพ็คเกจกายภาพบำบัด' : ' แพ็คเกจ Homecare'}
              </Link>
              {' '}เพื่อให้เคสอื่นที่ใช้แพ็คเกจเดียวกันได้ด้วย
            </p>
          )}
          {seePay && pickedService && packagePay != null && Number(form.staff_pay) !== packagePay && (
            <p className="form-hint muted">
              ค่าตอบแทนตามแพ็คเกจคือ <strong>{formatBaht(packagePay)}</strong> — ตอนนี้ใช้ตัวเลขที่กรอกเองแทน{' '}
              <button
                type="button"
                className="inline-link"
                onClick={() => setForm((prev) => ({ ...prev, staff_pay: String(packagePay) }))}
              >
                ใช้ค่าตามแพ็คเกจ
              </button>
            </p>
          )}

          {/* เคสที่เริ่มก่อนเข้าระบบ (19 พ.ย. 2569) — ลูกค้าใช้บริการ/จ่ายเงินไปบางส่วนก่อนมีในระบบ
              จดเป็นยอดยกมา ไม่สร้างนัด/รับเงิน/ปล่อยค่าจ้างย้อนหลัง (ดู server/src/cases/addonLink.js) */}
          {!addonOf && !renewFrom && (
            <label className="checkbox-row full-row">
              <input
                type="checkbox"
                name="joined_midway"
                checked={Boolean(form.joined_midway)}
                disabled={serviceLocked}
                onChange={(e) => toggleMidway(e.target.checked)}
              />
              เคสนี้เริ่มก่อนเข้าระบบ (ย้ายเข้ากลางทาง — ใช้บริการหรือชำระเงินไปบางส่วนแล้ว)
            </label>
          )}
          {form.joined_midway && (
            <div className="midway-box full-row">
              <p className="form-hint muted">
                เลือก<strong>แพ็กเกจเดิม</strong>ที่ลูกค้าซื้อไว้ด้านบน (เลือกแพ็กที่ปิดขายแล้วได้) ·
                {' '}<strong>วันเริ่ม</strong> = วันที่เริ่มใช้บริการจริง (ย้อนหลังได้) ·
                {' '}<strong>ค่าบริการ</strong> = ราคาที่ลูกค้าซื้อจริง
              </p>
              <div className="midway-grid">
                <label>ใช้ไปแล้วก่อนเข้าระบบ ({carryUnit})
                  <input type="number" min="0" step="1" inputMode="numeric" disabled={serviceLocked} {...field('carried_used')} />
                  {carryOver
                    ? <span className="field-error">เกินแพ็กเกจ — แพ็กนี้มี {carryCap} {carryUnit}</span>
                    : fieldError('carried_used')}
                </label>
                <fieldset className="midway-pay" disabled={serviceLocked}>
                  <legend>การชำระเงินของลูกค้าก่อนเข้าระบบ</legend>
                  <div className="midway-radios">
                    {[['full', 'ชำระครบแล้ว'], ['partial', 'ชำระบางส่วน'], ['none', 'ยังไม่ชำระ']].map(([v, label]) => (
                      <label key={v} className="radio-row">
                        <input
                          type="radio"
                          name="prepay_mode"
                          value={v}
                          checked={form.prepay_mode === v}
                          onChange={() => setForm((prev) => ({ ...prev, prepay_mode: v }))}
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                  {form.prepay_mode === 'partial' && (
                    <label>ชำระแล้ว (บาท)
                      <input type="number" min="0" step="0.01" {...field('carried_paid')} />
                      {fieldError('carried_paid')}
                    </label>
                  )}
                </fieldset>
                {seePay && (
                  <label>ค่าจ้างที่จ่ายพนักงานไปแล้ว (บาท)
                    <input type="number" min="0" step="0.01" disabled={serviceLocked} {...field('carried_staff_paid')} />
                    {fieldError('carried_staff_paid')}
                  </label>
                )}
              </div>
              {carrySummary && <p className="midway-summary">{carrySummary}</p>}
            </div>
          )}
        </div>

        {/* ต่อเคส Homecare: คอร์สกายภาพของรอบก่อนย้ายตามมา เมื่อรอบใหม่เริ่ม (วิธี A แบบจองย้าย · 10 พ.ย. 2569) */}
        {renewFrom && isHomecare && prevPacks.length > 0 && (
          <div className="link-addon-hint" role="group" aria-label="คอร์สกายภาพของรอบก่อน">
            <p>
              <strong>คอร์สกายภาพของรอบก่อน</strong>
              {' '}— จะย้ายมาอยู่กับรอบนี้<strong>เมื่อรอบนี้เริ่ม</strong> (ระหว่างนี้ยังอยู่กับรอบก่อนที่กำลังให้บริการ)
            </p>
            <div className="link-addon-choices">
              {prevPacks.map((a) => (
                a.bill_with_parent ? (
                  <p key={a.case_id} className="form-hint link-addon-sub" style={{ paddingLeft: 0 }}>
                    <strong>{a.physio_package_name ?? 'คอร์สกายภาพ'}</strong> — ไม่ย้าย: เก็บเงินอยู่ในใบแจ้งหนี้ของรอบก่อนแล้ว (ย้ายแล้วจะถูกเก็บซ้ำ)
                  </p>
                ) : (
                  <label key={a.case_id} className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={!carrySkip.has(a.case_id)}
                      onChange={(e) => setCarrySkip((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.delete(a.case_id);
                        else next.add(a.case_id);
                        return next;
                      })}
                    />
                    ย้าย <strong>{a.physio_package_name ?? 'คอร์สกายภาพ'}</strong>
                    <span className="muted">
                      {' · '}นัดแล้ว {a.booked}{a.physio_sessions ? `/${a.physio_sessions}` : ''} ครั้ง · มาแล้ว {a.attended} ครั้ง
                    </span>
                  </label>
                )
              ))}
            </div>
          </div>
        )}

        {/* ทิศทาง 1 — เปิดกายภาพ ขณะผู้รับบริการมีเคส Homecare เดินอยู่ (ทางเลือก A · 10 พ.ย. 2569) */}
        {homecareParents.length > 0 && (
          <div className="link-addon-hint" role="group" aria-label="ผูกกับเคส Homecare">
            <p>
              <strong>{form.client_name || 'ผู้รับบริการคนนี้'} มีเคส Homecare ที่ยังให้บริการอยู่</strong>
              {' '}— เปิดเคสกายภาพนี้เป็นแพ็กเสริมของเคสนั้น รายการเคสจะแสดงเป็นแถวเดียวกัน
            </p>
            <div className="link-addon-choices">
              {homecareParents.map((c) => (
                <label key={c.case_id} className="checkbox-row">
                  <input
                    type="radio"
                    name="link_parent"
                    checked={linkParent === c.case_id}
                    onChange={() => setLinkChoice(c.case_id)}
                  />
                  เปิดเป็นแพ็กเสริมของ <strong>{caseLabel(c)}</strong>
                  <span className="muted"> · {caseCode(c.case_id)}</span>
                </label>
              ))}
              {linkParent && !form.physio_package_id && (
                <p className="form-hint link-addon-sub">เลือกแพ็คเกจกายภาพก่อน จึงจะเปิดเป็นแพ็กเสริมได้ (ยังไม่เลือก = บันทึกเป็นเคสแยก)</p>
              )}
              {linkParent && (
                <label className="checkbox-row link-addon-sub">
                  <input type="checkbox" checked={linkBill} onChange={(e) => setLinkBill(e.target.checked)} />
                  เก็บเงินรวมในใบแจ้งหนี้ของ Homecare (ใบ Homecare ออกไปแล้ว = ระบบออกใบแยกให้แทน)
                </label>
              )}
              <label className="checkbox-row">
                <input type="radio" name="link_parent" checked={!linkParent} onChange={() => setLinkChoice('')} />
                เปิดเป็นเคสแยก <span className="muted">(ไม่เกี่ยวกับเคส Homecare เช่น คนละผู้จ่าย)</span>
              </label>
            </div>
          </div>
        )}

        {/* ทิศทาง 2 — เปิด Homecare ขณะผู้รับบริการมีเคสกายภาพเดินอยู่ที่ยังไม่ผูก (ทางเลือก A · 10 พ.ย. 2569) */}
        {orphanPhysio.length > 0 && (
          <div className="link-addon-hint" role="group" aria-label="ผูกเคสกายภาพเดิม">
            <p>
              <strong>{form.client_name || 'ผู้รับบริการคนนี้'} มีเคสกายภาพที่ยังเดินอยู่</strong>
              {' '}— ผูกเป็นแพ็กเสริมของเคส Homecare นี้ รายการเคสจะแสดงเป็นแถวเดียวกัน (ใบแจ้งหนี้/นัด/ค่าจ้างของกายภาพไม่เปลี่ยน)
            </p>
            <div className="link-addon-choices">
              {orphanPhysio.map((c) => (
                <label key={c.case_id} className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={!orphanSkip.has(c.case_id)}
                    onChange={(e) => setOrphanSkip((prev) => {
                      const next = new Set(prev);
                      if (e.target.checked) next.delete(c.case_id);
                      else next.add(c.case_id);
                      return next;
                    })}
                  />
                  ผูก <strong>{caseLabel(c)}</strong>
                  <span className="muted"> · {caseCode(c.case_id)}{c.fee != null ? ` · ${formatBaht(c.fee)}` : ''}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        {/* แพ็กกายภาพเสริม (ไม่บังคับ) — ลูกค้า Homecare ซื้อคอร์สกายภาพพร้อมกัน
            ไม่ได้รวมเข้าเคสนี้: บันทึกแล้วระบบเปิดเคสกายภาพแยกที่ผูกกับเคสนี้ (ใบแจ้งหนี้/นัด/ค่าจ้างแยก) */}
        {canAddPhysio && (
          <div className="physio-addon-form">
            <h3>แพ็กกายภาพเสริม <span className="muted">(ไม่บังคับ)</span></h3>
            <div className="grid">
              <label>แพ็คเกจกายภาพบำบัด
                <SearchSelect value={physioAddon.physio_package_id} onChange={(e) => pickAddonPkg(e.target.value)}>
                  <option value="">— ไม่ซื้อแพ็กกายภาพ —</option>
                  {physio.filter((p) => p.active).map((p) => (
                    <option key={p.physio_package_id} value={p.physio_package_id}>
                      {`${p.name} · ${p.sessions} ครั้ง${p.duration_months ? ` · ${p.duration_months} เดือน` : ''} · ${formatBaht(p.special_price)}`}
                    </option>
                  ))}
                </SearchSelect>
              </label>
              {addonPkg && (
                <>
                  <label>ค่าแพ็กกายภาพ (บาท)
                    <input
                      type="number" min="0" step="0.01" name="physio_addon_fee"
                      value={physioAddon.fee}
                      onChange={(e) => setPhysioAddon((prev) => ({ ...prev, fee: e.target.value }))}
                    />
                  </label>
                  <label>วันเริ่มคอร์ส (ถ้ามี)
                    <DateInput name="physio_addon_start"
                      value={physioAddon.start_date}
                      onChange={(e) => setPhysioAddon((prev) => ({ ...prev, start_date: e.target.value }))}
                    />
                  </label>
                  <label className="checkbox-row full-row">
                    <input
                      type="checkbox"
                      checked={physioAddon.bill_with_parent}
                      onChange={(e) => setPhysioAddon((prev) => ({ ...prev, bill_with_parent: e.target.checked }))}
                    />
                    ออกใบแจ้งหนี้ใบเดียวกับ Homecare (แพ็กเป็นบรรทัดหนึ่งในใบ · มัดจำหักจากค่า Homecare)
                  </label>
                </>
              )}
            </div>
            <p className="form-hint muted">
              {addonPkg
                ? physioAddon.bill_with_parent
                  ? 'บันทึกแล้วระบบเปิดเป็นเคสกายภาพแยก (นัด/ค่าจ้างแยก) แต่เก็บเงินรวมในใบแจ้งหนี้ของ Homecare ใบเดียว — เลือกนักกายภาพและลงนัดได้ที่เคสกายภาพ'
                  : 'บันทึกแล้วระบบเปิดเป็นเคสกายภาพแยก พร้อมใบแจ้งหนี้ (ร่าง) ของแพ็กนี้เอง — เลือกนักกายภาพและลงนัดได้ที่เคสกายภาพ'
                : 'ลูกค้าซื้อคอร์สกายภาพพร้อม Homecare — เลือกแพ็กที่นี่ ระบบเปิดเป็นเคสกายภาพแยกให้ (ใบแจ้งหนี้ นัด และค่าจ้างแยกจาก Homecare)'}
            </p>
          </div>
        )}

        {/* อุปกรณ์เสริม — คิดเงินแยกจากค่าบริการ แล้วบวกเข้ายอดใบแจ้งหนี้ (ใบร่าง/ใบที่ยังไม่รับเงินปรับตามให้เอง)
            อยู่นอก .grid ของรายละเอียดเคสโดยตั้งใจ: ในกริดกล่องนี้ถูกบีบเหลือหนึ่งคอลัมน์บนบางจอ
            (เคยเจอบนมือถือ — ชื่อหัวข้อกับปุ่มเพิ่มหักเป็นสองบรรทัด) แยกออกมาจึงกว้างเต็มฟอร์มเสมอ */}
        <section className="addons-field" aria-labelledby="addons-title">
          <h3 id="addons-title">อุปกรณ์เสริม <span className="muted">(คิดเงินเพิ่ม)</span></h3>
          {form.addons.length === 0 && <p className="muted">ยังไม่มีอุปกรณ์เสริม</p>}
          {/* ชื่ออุปกรณ์จากหมวดอุปกรณ์เสริม (หน้า "หมวดหมู่") — เป็นคำแนะนำ พิมพ์ชื่ออื่นเองได้เหมือนเดิม */}
          {equipmentNames.length > 0 && (
            <datalist id="equipment-names">
              {equipmentNames.map((e) => <option key={e.name} value={e.name} label={equipmentHint(e)} />)}
            </datalist>
          )}
          {form.addons.map((a, i) => (
            <div className="addon-row" key={i}>
              <label>ชื่ออุปกรณ์
                <input
                  name={`addons.${i}.name`}
                  value={a.name}
                  list={equipmentNames.length > 0 ? 'equipment-names' : undefined}
                  placeholder="เช่น เตียงลม, รถเข็น"
                  aria-invalid={fieldErrors[`addons.${i}.name`] ? true : undefined}
                  onChange={(e) => {
                    setAddon(i, 'name', e.target.value);
                    // ชื่อตรงกับอุปกรณ์ที่ตั้งราคาไว้ (หน้าหมวดหมู่) = เติมราคาตามรูปแบบ เช่า/ซื้อขาด ให้เอง · แก้เองต่อได้
                    const price = equipmentPrice(cats, e.target.value, a.kind);
                    if (price != null) setAddon(i, 'unit_price', String(price));
                  }}
                />
                {fieldError(`addons.${i}.name`)}
              </label>
              <label>รูปแบบ
                <SearchSelect
                  name={`addons.${i}.kind`}
                  value={a.kind}
                  onChange={(e) => {
                    setAddon(i, 'kind', e.target.value);
                    const price = equipmentPrice(cats, a.name, e.target.value);
                    if (price != null) setAddon(i, 'unit_price', String(price));
                  }}
                >
                  <option value="rent">เช่า</option>
                  <option value="sale">ซื้อขาด</option>
                </SearchSelect>
              </label>
              <label>จำนวน
                <input
                  type="number" min="0" step="any"
                  name={`addons.${i}.quantity`}
                  value={a.quantity}
                  aria-invalid={fieldErrors[`addons.${i}.quantity`] ? true : undefined}
                  onChange={(e) => setAddon(i, 'quantity', e.target.value)}
                />
                {fieldError(`addons.${i}.quantity`)}
              </label>
              <label>ราคาต่อหน่วย (บาท)
                <input
                  type="number" min="0" step="0.01"
                  name={`addons.${i}.unit_price`}
                  value={a.unit_price}
                  aria-invalid={fieldErrors[`addons.${i}.unit_price`] ? true : undefined}
                  onChange={(e) => setAddon(i, 'unit_price', e.target.value)}
                />
                {fieldError(`addons.${i}.unit_price`)}
              </label>
              <button
                type="button"
                className="btn danger-ghost"
                aria-label={`ลบ ${a.name || 'อุปกรณ์แถวนี้'}`}
                onClick={() => removeAddon(i)}
              >
                ลบ
              </button>
            </div>
          ))}
          <div className="addon-foot">
            <button type="button" className="btn addon-add" onClick={addAddon}>+ เพิ่มอุปกรณ์เสริม</button>
            {form.addons.length > 0 && (
              <p className="form-hint muted">
                รวมอุปกรณ์เสริม <strong>{formatBaht(addonsTotal(form.addons))}</strong>
              </p>
            )}
          </div>
        </section>

        {/* หัตถการเพิ่มเติม — คิดเงินแยก บวกเข้ายอดใบแจ้งหนี้เหมือนอุปกรณ์เสริม
            แต่ละรายการได้เลข VN แยกของตัวเอง (ระบบออกให้ตอนบันทึก) */}
        <section className="addons-field" aria-labelledby="procedures-title">
          <h3 id="procedures-title">หัตถการ <span className="muted">(คิดเงินเพิ่ม · ได้ VN แยกรายการละหนึ่งเลข)</span></h3>
          {form.procedures.length === 0 && <p className="muted">ยังไม่มีหัตถการ</p>}
          {form.procedures.map((p, i) => (
            <div className="addon-row procedure-row" key={i}>
              <label>ชื่อหัตถการ
                <ProcedureNameInput
                  name={`procedures.${i}.name`}
                  value={p.name}
                  placeholder="พิมพ์ค้นหาหัตถการ (อย่างน้อย 3 ตัวอักษร) เช่น ทำแผล"
                  aria-invalid={fieldErrors[`procedures.${i}.name`] ? true : undefined}
                  onChange={(v) => setProcedure(i, 'name', v)}
                  onPick={(proc, price) => {
                    setProcedure(i, 'name', proc.name);
                    if (price != null) setProcedure(i, 'unit_price', String(price));
                  }}
                />
                {fieldError(`procedures.${i}.name`)}
              </label>
              <label>ราคาหัตถการ (บาท)
                <input
                  type="number" min="0" step="0.01"
                  name={`procedures.${i}.unit_price`}
                  value={p.unit_price}
                  aria-invalid={fieldErrors[`procedures.${i}.unit_price`] ? true : undefined}
                  onChange={(e) => setProcedure(i, 'unit_price', e.target.value)}
                />
                {fieldError(`procedures.${i}.unit_price`)}
              </label>
              <button
                type="button"
                className="btn danger-ghost"
                aria-label={`ลบ ${p.name || 'หัตถการแถวนี้'}`}
                onClick={() => removeProcedure(i)}
              >
                ลบ
              </button>
            </div>
          ))}
          <div className="addon-foot">
            <button type="button" className="btn addon-add" onClick={addProcedure}>+ เพิ่มหัตถการ</button>
            {(form.addons.length > 0 || form.procedures.length > 0) && (
              <p className="form-hint muted">
                ยอดในใบแจ้งหนี้ = ค่าบริการ + อุปกรณ์เสริม + หัตถการ ={' '}
                <strong>{formatBaht(Number(form.fee || 0) + extrasTotal)}</strong>
              </p>
            )}
          </div>
        </section>

        {/* ต่อเคส: ซื้อขาด/หัตถการของรอบก่อน ไม่ได้ต่อให้เอง (ลูกค้าจ่ายไปแล้ว/ทำไปแล้ว) — รอบนี้มีอีกก็กดต่อ */}
        {renewLeftover.length > 0 && (
          <section className="addons-field renew-leftover" aria-labelledby="renew-leftover-title">
            <h3 id="renew-leftover-title">
              รายการของรอบก่อนที่ไม่ได้ต่อให้ <span className="muted">(ซื้อขาด/หัตถการ — เก็บเงินไปแล้วในรอบก่อน)</span>
            </h3>
            <ul className="renew-leftover-list">
              {renewLeftover.map((a, i) => (
                <li key={`${a.name}-${i}`}>
                  <span>
                    {isProcedure(a) ? 'หัตถการ' : 'ซื้อขาด'}: {a.name}
                    {!isProcedure(a) && Number(a.quantity) !== 1 && ` × ${a.quantity}`}
                    {' · '}{formatBaht(Number(a.unit_price) * Number(a.quantity ?? 1))}
                  </span>
                  <button type="button" className="btn tiny" onClick={() => carryLeftover(i)}>+ ต่อรายการนี้</button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {folded('patient') ? (
          <CopiedRow
            title="ผู้รับการดูแล"
            summary={[
              form.client_name || 'ยังไม่ระบุชื่อ',
              form.patient_id,
              form.patient_age !== '' && `${form.patient_age} ปี`,
              clip(form.medical_history, 50) && `โรคประจำตัว: ${clip(form.medical_history, 50)}`,
            ].filter(Boolean).join(' · ')}
            onOpen={() => unfold('patient')}
          />
        ) : (<>
        <h2>ผู้รับการดูแล</h2>

        {isEdit ? (
          /* แก้ไขเคส: ข้อมูลผู้รับบริการในเคยคือ snapshot ณ วันให้บริการ — แก้ตรงนี้ไม่กระทบแฟ้มผู้รับบริการ */
          <>
            {form.patient_id && (
              <p className="notice snapshot-note">
                ผูกกับแฟ้มผู้รับบริการ <Link className="link" to={`/patients/${form.patient_id}`}>{form.patient_id}</Link>
                {' '}· การแก้ด้านล่างแก้เฉพาะข้อมูลในเคสนี้ (snapshot) ไม่กระทบแฟ้มผู้รับบริการ
              </p>
            )}
            {/* เคสที่เปิดตอนรู้แค่ผู้ว่าจ้าง — server สร้างแฟ้มให้เมื่อได้ชื่อ (cases/repo.js → patientForNamedCase) */}
            {!form.patient_id && original && !original.client_name && (
              <p className="notice snapshot-note">
                เคสนี้ยังไม่มีแฟ้มผู้รับบริการ — กรอกชื่อและรหัสผู้รับบริการ (KN) แล้วกดบันทึก ระบบจะสร้างแฟ้มผู้รับการดูแล
                {' '}ผูกกับผู้ว่าจ้างของเคสนี้ให้อัตโนมัติ
              </p>
            )}
            <div className="grid">
              <label>ชื่อผู้รับบริการ {payerKnown ? '(ว่างได้ — ยังไม่ทราบชื่อ)' : '*'}<input {...field('client_name')} />{fieldError('client_name')}</label>
              {!form.patient_id && !original?.client_name && (
                <label>รหัสผู้รับบริการ (KN) — ใช้เป็นรหัสเคสด้วย *
                  <PatientCodeInput
                    name="patient_code"
                    checker={(code) => api.checkPatientId(code)}
                    takenLabel="รหัสนี้ถูกใช้กับผู้รับบริการคนอื่นแล้ว"
                    value={form.patient_code}
                    invalid={Boolean(fieldErrors.patient_code)}
                    onChange={(code) => {
                      setForm((prev) => ({ ...prev, patient_code: code }));
                      setFieldErrors((prev) => (prev.patient_code ? { ...prev, patient_code: undefined } : prev));
                    }}
                  />
                  {fieldError('patient_code')}
                </label>
              )}
              <label>เพศ
                <SearchSelect {...field('patient_gender')}>
                  <option value="">— ไม่ระบุ —</option>
                  {Object.entries(GENDER_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </SearchSelect>
              {fieldError('patient_gender')}
              </label>
              <label>อายุ (ปี)<input type="number" min="0" max="130" {...field('patient_age')} />{fieldError('patient_age')}</label>
              <label className="span-2">โรคประจำตัว
                <textarea rows={2} {...field('medical_history')} />
                {fieldError('medical_history')}
              </label>
            </div>
          </>
        ) : pickedPatient ? (
          /* เปิดเคสใหม่ + เลือกผู้รับบริการแล้ว: โชว์ข้อมูลแบบอ่านอย่างเดียว (ตัวตนมาจากแฟ้ม ไม่พิมพ์ซ้ำ) */
          <>
            {pickedPatient.allergies && (
              <p className="notice allergy-alert">
                <strong><LineIcon name="alert" className="text-ico" />แพ้ยา:</strong> {pickedPatient.allergies}
              </p>
            )}
            {pickedPatient.food_allergies && (
              <p className="notice allergy-alert">
                <strong><LineIcon name="alert" className="text-ico" />แพ้อาหาร:</strong> {pickedPatient.food_allergies}
              </p>
            )}
            <div className="picked-customer">
              <div>
                <strong>{pickedPatient.name}</strong>
                <p className="muted">
                  <span className="mono">{pickedPatient.patient_id}</span>
                  {shownAge(pickedPatient) && ` · ${GENDER_LABELS[pickedPatient.gender] ?? ''} ${shownAge(pickedPatient)}`}
                  {pickedPatient.medical_history && ` · โรคประจำตัว: ${pickedPatient.medical_history}`}
                </p>
              </div>
              <button type="button" className="btn" onClick={unpickPatient}>เปลี่ยนผู้รับบริการ</button>
            </div>
          </>
        ) : (
          /* เปิดเคสใหม่ + ยังไม่เลือก: ค้นหาผู้รับบริการเดิม หรือกรอกเพื่อสร้างแฟ้มใหม่ */
          <>
            <div className="customer-picker">
              <label className="customer-search">
                ค้นหาผู้รับการดูแล (รหัส / ชื่อ / เลขบัตร)
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>

              {/* ยังไม่พิมพ์ค้นหา + รู้ผู้ว่าจ้างแล้ว -> เสนอคนในความดูแลของลูกค้ารายนั้นให้กดเลือกเลย */}
              {!query.trim() && ownPatients.length > 0 && (
                <>
                  <p className="muted picker-hint">
                    ผู้รับการดูแลของ{payer ? ` ${payer.name}` : 'ลูกค้ารายนี้'} — กดเลือกได้เลย
                  </p>
                  <ul className="customer-results">
                    {ownPatients.map((p) => (
                      <li key={p.patient_id}>
                        <button type="button" onClick={() => pickPatient(p)}>
                          <strong>{p.name}{p.nickname && ` (${p.nickname})`}</strong>
                          <span className="muted">
                            <span className="mono">{p.patient_id}</span>
                            {p.employer_relation ? ` · ผู้ว่าจ้างเป็น${p.employer_relation}` : p.relation_to_customer && ` · ${p.relation_to_customer}`}
                            {shownAge(p) && ` · ${shownAge(p)}`}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}

              {matches.length > 0 && (
                <ul className="customer-results">
                  {matches.map((p) => (
                    <li key={p.patient_id}>
                      <button type="button" onClick={() => pickPatient(p)}>
                        <strong>{p.name}{p.nickname && ` (${p.nickname})`}</strong>
                        <span className="muted">
                          <span className="mono">{p.patient_id}</span>
                          {shownAge(p) && ` · ${shownAge(p)}`}
                          {p.customer_name && ` · ผู้ว่าจ้าง ${p.customer_name}`}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              {query && matches.length === 0 && (
                <p className="muted">ไม่พบผู้รับการดูแลที่ตรงกับ "{query}" — กรอกด้านล่างเพื่อสร้างแฟ้มใหม่</p>
              )}
            </div>

            <h3>ข้อมูลผู้รับบริการใหม่</h3>
            <div className="grid">
              <label>ชื่อผู้รับบริการ {payerKnown ? '(ว่างได้ — ยังไม่ทราบชื่อ)' : '*'}<input {...field('client_name')} />{fieldError('client_name')}</label>
              {!form.patient_id && (
                <label>รหัสผู้รับบริการ (KN) — ใช้เป็นรหัสเคสด้วย {payerKnown ? '(กรอกเมื่อมีชื่อผู้รับบริการ)' : '*'}
                  <PatientCodeInput
                    name="patient_code"
                    checker={(code) => api.checkPatientId(code)}
                    takenLabel="รหัสนี้ถูกใช้กับผู้รับบริการคนอื่นแล้ว"
                    value={form.patient_code}
                    invalid={Boolean(fieldErrors.patient_code)}
                    onChange={(code) => {
                      setForm((prev) => ({ ...prev, patient_code: code }));
                      setFieldErrors((prev) => (prev.patient_code ? { ...prev, patient_code: undefined } : prev));
                    }}
                  />
                  {fieldError('patient_code')}
                </label>
              )}
              <label>เพศ
                <SearchSelect {...field('patient_gender')}>
                  <option value="">— ไม่ระบุ —</option>
                  {Object.entries(GENDER_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </SearchSelect>
              {fieldError('patient_gender')}
              </label>
              <label>อายุ (ปี)<input type="number" min="0" max="130" {...field('patient_age')} />{fieldError('patient_age')}</label>

              <label>น้ำหนัก (กก.)<input type="number" min="0" step="0.1" {...field('weight_kg')} />{fieldError('weight_kg')}</label>
              <label>ส่วนสูง (ซม.)<input type="number" min="0" step="0.1" {...field('height_cm')} />{fieldError('height_cm')}</label>
              <label className="span-2">โรคประจำตัว
                <textarea rows={2} {...field('medical_history')} />
                {fieldError('medical_history')}
              </label>
              <label className="span-2">แพ้ยา
                <textarea rows={2} {...field('allergies')} />
                {fieldError('allergies')}
              </label>
              <label className="span-2">แพ้อาหาร
                <textarea rows={2} {...field('food_allergies')} />
                {fieldError('food_allergies')}
              </label>
            </div>

          </>
        )}
        </>)}
        {/* แพ้ยา/แพ้อาหาร ต้องเห็นเสมอ แม้หมวดผู้รับการดูแลถูกพับไว้ */}
        {folded('patient') && pickedPatient?.allergies && (
          <p className="notice allergy-alert">
            <strong><LineIcon name="alert" className="text-ico" />แพ้ยา:</strong> {pickedPatient.allergies}
          </p>
        )}
        {folded('patient') && pickedPatient?.food_allergies && (
          <p className="notice allergy-alert">
            <strong><LineIcon name="alert" className="text-ico" />แพ้อาหาร:</strong> {pickedPatient.food_allergies}
          </p>
        )}

        {folded('assess') ? (
          <CopiedRow
            title="การประเมิน / อาการ"
            summary={clip(form.current_symptoms) || clip(form.care_goal) || 'ยังไม่ได้กรอก — กด "แก้" ถ้ารอบนี้อาการเปลี่ยน'}
            onOpen={() => unfold('assess')}
          />
        ) : (<>
        <h2>การประเมิน / อาการครั้งนี้</h2>
        <div className="grid">
          <label className="span-2">อาการปัจจุบัน
            <textarea rows={2} {...field('current_symptoms')} />
            {fieldError('current_symptoms')}
          </label>
          <label className="span-2">จุดประสงค์ในการดูแล
            <textarea rows={2} {...field('care_goal')} />
            {fieldError('care_goal')}
          </label>
        </div>
        </>)}

        {folded('geo') ? (
          <CopiedRow
            title="ที่อยู่และพิกัด"
            summary={[
              clip(form.address, 60) || 'ไม่มีที่อยู่',
              form.geo_lat !== '' && form.geo_lng !== '' ? 'ตั้งพิกัดเช็คอินแล้ว' : 'ยังไม่ตั้งพิกัดเช็คอิน',
            ].join(' · ')}
            onOpen={() => unfold('geo')}
          />
        ) : (<>
        <h2>พิกัดสถานที่ดูแล (สำหรับเช็คอิน)</h2>
        <div className="geo-section">
          {/* ที่อยู่อยู่คู่กับพิกัด — พิมพ์ที่อยู่แล้วกด "ใช้ที่อยู่ด้านบน" ค้นพิกัดต่อได้ทันที */}
          <label className="geo-label">ที่อยู่สถานที่ดูแล
            <textarea rows={2} {...field('address')} />
            {fieldError('address')}
          </label>
          <label className="geo-label">ค้นหาสถานที่ หรือวางลิงก์ Google Maps
            <input
              value={locQuery}
              onChange={(e) => setLocQuery(e.target.value)}
              onKeyDown={(e) => {
                // Enter = ค้นหา ไม่ใช่ submit ทั้งฟอร์ม (กันเคสถูกบันทึกก่อนตั้งใจ)
                if (e.key === 'Enter') {
                  e.preventDefault();
                  findLocation();
                }
              }}
            />
          </label>

          <div className="geo-actions">
            <button type="button" className="btn" disabled={finding || !locQuery.trim()} onClick={findLocation}>
              {finding ? 'กำลังค้นหา…' : <><LineIcon name="search" />ค้นหา / อ่านลิงก์</>}
            </button>
            {/* ที่อยู่พิมพ์ไปแล้วด้านบน ไม่มีเหตุผลให้ต้องพิมพ์ซ้ำในช่องค้นหาอีกรอบ */}
            {form.address?.trim() && (
              <button type="button" className="btn" disabled={finding} onClick={useTypedAddress}>
                ใช้ที่อยู่ด้านบน
              </button>
            )}
            {form.geo_lat !== '' && (
              <button type="button" className="btn danger-ghost" onClick={clearGeo}>ล้างพิกัด</button>
            )}
          </div>

          {locError && <p className="error geo-error">{locError}</p>}

          {/* พิมพ์ชื่อแล้วเจอหลายที่ — ให้เลือก */}
          {candidates.length > 0 && (
            <ul className="customer-results">
              {candidates.map((c, i) => (
                <li key={`${c.lat},${c.lng},${i}`}>
                  <button type="button" onClick={() => applyLocation(c.lat, c.lng, c.formatted)}>
                    <strong>{c.name ?? c.formatted}</strong>
                    {c.name && c.formatted && <span className="muted">{c.formatted}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}

          {/* มีพิกัดแล้ว (เพิ่งค้นหา/อ่านลิงก์ หรือโหลดมาจากเคสเดิม) — โชว์ที่อยู่ + แผนที่ให้ปรับหมุด
              เดิมเป็นแผนที่รูปนิ่ง ปักมาตรงไหนก็ต้องเอาตรงนั้น
              แต่การค้นด้วยชื่อจะได้จุดกลางอาคาร ซึ่งห่างจากประตูจริงได้เป็นร้อยเมตรในตึกใหญ่
              และพิกัดนี้คือตัวตัดสินว่าพนักงานจะโดนธง "นอกพื้นที่" ตอนเช็คอินหรือไม่ (รัศมีปริยาย 200 ม.)
              ลากหมุดได้จึงเป็นวิธีเดียวที่ปักตรงบ้านในซอยซึ่ง Google ไม่รู้จักได้ */}
          {form.geo_lat !== '' && form.geo_lng !== '' && (
            <div className="geo-result">
              <p className="geo-set">
                <span className="geo-set-pin"><LineIcon name="pin" className="text-ico" />ตั้งพิกัดแล้ว</span>
                <span className="geo-set-addr">{resolvedAddress ?? `${form.geo_lat}, ${form.geo_lng}`}</span>
              </p>
              <p className="form-hint muted">
                ลากหมุดหรือแตะบนแผนที่เพื่อย้ายไปจุดที่พนักงานต้องไปถึงจริง (ประตูบ้าน/ตึก) —
                ยิ่งตรงจุด การตรวจระยะตอนเช็คอินยิ่งแม่น
              </p>
              <MapPicker
                lat={form.geo_lat}
                lng={form.geo_lng}
                onChange={(lat, lng) =>
                  setForm((prev) => ({ ...prev, geo_lat: lat.toFixed(6), geo_lng: lng.toFixed(6) }))
                }
              />
            </div>
          )}
        </div>
        </>)}

        <h2>{isEdit ? 'หมายเหตุ' : 'จับคู่พนักงาน'}</h2>
        <div className="grid">
          {!isEdit && (
            <div className="span-2 case-staff-pick">
              <span className="case-staff-label">
                พนักงานที่รับเคส{pickedStaff.length > 0 && ` (${pickedStaff.length} คน)`}
              </span>
              {/* เลือกได้หลายคน — คนแรกเป็นผู้รับผิดชอบหลัก (กะที่ลงโดยไม่ระบุคนจะเป็นของคนนี้) คนถัดไปเข้าทีมดูแลเคส */}
              {pickedStaff.map((empId, i) => {
                const e = staffById(empId);
                return (
                  <div className="assignee" key={empId}>
                    <div>
                      <strong>
                        {e ? `${e.first_name} ${e.last_name}` : empId}
                        {e?.nickname ? ` (${e.nickname})` : ''}
                      </strong>
                      <p className="muted">
                        <span className="mono">{empId}</span>
                        {e && ` · ${POSITION_LABELS[e.position] ?? e.position}`}
                        {e && coverText(form, e.position) && <span className="cover-tag">{coverText(form, e.position)}</span>}
                        {' · '}{i === 0 ? 'ผู้รับผิดชอบหลัก' : 'ทีมดูแลเคส'}
                      </p>
                    </div>
                    <button type="button" className="btn danger-ghost" onClick={() => removeStaff(empId)}>
                      นำออก
                    </button>
                  </div>
                );
              })}
              <StaffPicker
                name="assigned_to"
                label="เพิ่มพนักงานที่รับเคส"
                staff={pickableStaff}
                value=""
                wantedPositions={wantedPositions}
                coverPositions={coverPositions}
                placeholder={pickedStaff.length ? '+ เพิ่มพนักงานอีกคน' : sendTo ? `— ส่งให้ ${sendTo.name} (เลือกพนักงานแทนได้) —` : '— ยังไม่จับคู่ (จับคู่ทีหลังได้) —'}
                emptyText={pickedStaff.length ? 'เลือกพนักงานที่ตรงกับบริการนี้ครบแล้ว' : 'ยังไม่มีพนักงานตำแหน่งที่ตรงกับบริการนี้'}
                invalid={Boolean(fieldErrors.assigned_to)}
                onChange={addStaff}
              />
              {fieldError('assigned_to')}
              {partnerChoices.length > 0 && (
                <div className="time-chips who-chips case-partner-chips" role="radiogroup" aria-label="หรือส่งให้พาร์ทเนอร์">
                  <span className="muted time-chips-label">หรือส่งให้พาร์ทเนอร์</span>
                  {partnerChoices.map((p) => {
                    const on = sendTo?.partner_id === p.partner_id;
                    return (
                      <button key={p.partner_id} type="button" role="radio" aria-checked={on}
                        className={`btn tiny ${on ? 'primary' : ''}`}
                        title={`เปิดเคสแล้วไปลงนัดส่งให้ ${p.name} — หัวหน้าบริษัทเลือกคนไปเอง`}
                        onClick={() => pickPartner(p)}>
                        <PartnerLogo partner={p} size={18} />
                        {p.name}
                      </button>
                    );
                  })}
                </div>
              )}
              {partnerOptions.length > 0 && partnerChoices.length === 0 && (
                <p className="form-hint muted">
                  {caseKind
                    ? `ส่งให้พาร์ทเนอร์: ยังไม่มีบริษัทฝั่ง${caseKind === 'physio' ? 'กายภาพบำบัด' : ' Homecare'} — ตั้งประเภทบริษัทได้ที่ตั้งค่าระบบ › พาร์ทเนอร์`
                    : 'ส่งให้พาร์ทเนอร์: เลือกประเภทบริการของเคสก่อน แล้วจะเห็นบริษัทฝั่งนั้น'}
                </p>
              )}
              {sendTo && (
                <p className="form-hint muted">
                  เคสจะยังไม่มีผู้รับผิดชอบ — กดเปิดเคสแล้วระบบพาไปตารางลงนัด โดยเลือก {sendTo.name} ไว้ให้ · เลือกวัน/เวลาแล้วกดลงนัด
                  งานจะส่งถึงหัวหน้าบริษัท แล้วหัวหน้าเลือกคนไปเอง
                </p>
              )}
              {renewFrom && !renewTeamReady && renewInfo && (
                <p className="form-hint muted">
                  <LineIcon name="alert" className="text-ico" />โหลดทีมรอบก่อนไม่สำเร็จ — ระบบจะพาทีมรอบก่อนที่ยังรับงานได้มาให้เองตอนบันทึก
                </p>
              )}
              {renewTeamReady && (
                <p className="form-hint muted">
                  ทีมรอบก่อนตามมาให้แล้ว — คนที่รอบนี้ไม่ได้ไปต่อ กด "นำออก"
                  {renewDropped.length > 0 && (
                    <>
                      <br />
                      <LineIcon name="alert" className="text-ico" />ไม่ได้ตามมา (ลาออก/พักงาน/รับเคสไม่ได้แล้ว):{' '}
                      <strong>{renewDropped.join(', ')}</strong>
                    </>
                  )}
                </p>
              )}
            </div>
          )}

          {/* ต่อเคส: ลงกะรอบใหม่ตามแบบรอบก่อน (คนเดิม เวลาเดิม วันในสัปดาห์เดิม) — ลงให้หลังเปิดเคสสำเร็จ */}
          {renewFrom && patterns.length > 0 && (
            <fieldset className="full-row renew-shifts">
              <legend>ลงกะตามแบบรอบก่อน</legend>
              <p className="form-hint muted">ไม่บังคับ — ติ๊กเฉพาะแบบที่ต้องการให้ระบบลงให้หลังเปิดเคส · ไม่ติ๊กเลย = ไม่ลงนัดให้ (ลงเองที่หน้าเคสได้)</p>
              {!canSchedule && (
                <p className="form-hint muted">
                  <LineIcon name="alert" className="text-ico" />
                  {form.end_date && form.end_date < todayTH()
                    ? 'วันสิ้นสุดของรอบนี้ผ่านไปแล้ว — ไม่มีวันที่เหลือให้ลงกะ (ระบบไม่ลงกะย้อนหลัง)'
                    : 'กรอกวันเริ่มและวันสิ้นสุดของรอบนี้ก่อน จึงจะลงกะตามแบบรอบก่อนได้'}
                </p>
              )}
              {canSchedule && startsInPast && (
                <p className="form-hint muted">
                  <LineIcon name="alert" className="text-ico" />รอบนี้เริ่มก่อนวันนี้ — ลงกะให้ตั้งแต่วันนี้เป็นต้นไป
                  {' '}(กะย้อนหลังไม่มีใครไปทำ จะกลายเป็นขาดงาน) ถ้าไปทำงานจริงแล้วให้ลงกะย้อนหลังเองที่หน้าเคส
                </p>
              )}
              {patterns.map((p) => {
                const usable = patternUsable(p);
                const on = canSchedule && usable && patternsPicked.includes(p.key);
                return (
                  <label key={p.key} className={`checkbox-row${usable ? '' : ' muted'}`}>
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={!canSchedule || !usable}
                      onChange={(e) =>
                        setPatternsPicked((prev) =>
                          e.target.checked ? [...prev, p.key] : prev.filter((k) => k !== p.key))}
                    />
                    <span>
                      <strong>{patternDays(p)}</strong> · {patternTime(p)} · {p.assigned_name ?? 'ผู้รับผิดชอบหลัก'}
                      <span className="muted">
                        {' '}— รอบก่อน {p.count} กะ
                        {canSchedule && usable && ` · รอบนี้ ${patternCount(p)} กะ`}
                        {p.rare_weekdays.length > 0 &&
                          ` · ไม่รวมวัน${p.rare_weekdays.map((d) => WEEKDAYS[d]).join(' ')} ที่มีครั้งเดียว (นัดเลื่อน/แทรก)`}
                        {!usable && ' · คนนี้ไม่ได้อยู่ในเคสรอบนี้ เพิ่มเข้าพนักงานที่รับเคสก่อน'}
                      </span>
                    </span>
                  </label>
                );
              })}
              {patternShifts > 0 && (
                <p className="form-hint muted">
                  จะลงกะให้ {patternShifts} กะ หลังเปิดเคส · กะที่ชนกับงานอื่นของพนักงานยังลงให้ แต่จะแจ้งให้ตรวจ
                  {isPhysio && selectedPhysio?.sessions != null && patternShifts > selectedPhysio.sessions * qty && (
                    <>
                      <br />
                      <LineIcon name="alert" className="text-ico" />เกินจำนวนครั้งของแพ็คเกจ ({selectedPhysio.sessions * qty} ครั้ง)
                      {' '}— เอาติ๊กบางแบบออก หรือลดวันสิ้นสุด
                    </>
                  )}
                </p>
              )}
            </fieldset>
          )}

          {/* บอกให้รู้ว่ารายชื่อถูกกรองอยู่ ไม่ใช่ปล่อยให้สงสัยว่าทำไมคนที่หาไม่โผล่ */}
          {!isEdit && wantedPositions && (
            <p className="form-hint muted">
              {matchingStaff.length > 0 || coverStaff.length > 0 ? (
                <>
                  แสดง<strong>{wantedPositions.map((p) => POSITION_LABELS[p]).join('/')}</strong>
                  {' '}ที่ตรงกับบริการที่เลือก ({matchingStaff.length} คน)
                  {coverStaff.length > 0 && <> และตำแหน่งสูงกว่าที่ไปแทนได้ ({coverStaff.length} คน) · ค่าจ้างคิดตามแพ็กเกจ</>}
                </>
              ) : (
                <>
                  ยังไม่มีพนักงานตำแหน่ง<strong>{wantedPositions.map((p) => POSITION_LABELS[p]).join('/')}</strong>ในระบบ
                  {' '}— เปิดเคสไว้ก่อนแล้วจับคู่ทีหลังได้ หรือเพิ่มพนักงานที่หน้า
                  <Link className="link" to="/employees"> พนักงาน</Link>
                </>
              )}
            </p>
          )}
          <label className="span-2">หมายเหตุ<textarea rows={2} {...field('note')} />{fieldError('note')}</label>
        </div>

        {/* ติดขอบล่างจอ — ฟอร์มนี้ยาวที่สุดในระบบ แก้คำเดียวก็ไม่ควรต้องเลื่อนสุดทางไปกดปุ่ม */}
        <div className="form-actions sticky">
          <button className="btn primary" type="submit" disabled={saving}>
            {saving ? 'กำลังบันทึก…' : isEdit ? 'บันทึกการแก้ไข' : renewFrom ? `ต่อเคส (รอบที่ ${(renewSource?.round_no ?? 1) + 1})` : addonOf ? 'เพิ่มแพ็กกายภาพ' : 'เปิดเคส'}
          </button>
          <Link className="btn" to="/cases" onClick={confirmLeave}>ยกเลิก</Link>
        </div>
      </form>

      {confirmingService && original && (
        <div className="modal-backdrop modal-stacked" onClick={() => setConfirmingService(false)}>
          <div
            className="modal modal-narrow confirm-box"
            role="alertdialog"
            aria-modal="true"
            aria-label="ยืนยันการเปลี่ยนแพ็คเกจ"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-body confirm-body">
              <h2>เปลี่ยนแพ็คเกจของเคส {id}?</h2>
              <ul className="change-list">
                <li>บริการ: {serviceText(original)} → <strong>{serviceText(form)}</strong></li>
                <li>ค่าบริการ: {moneyText(original.fee)} → <strong>{moneyText(form.fee)}</strong></li>
                {seePay && (
                  <li>ค่าจ้างพนักงาน: {moneyText(original.staff_pay)} → <strong>{moneyText(form.staff_pay)}</strong></li>
                )}
              </ul>
              {syncedInvoices.length > 0 && (
                <p className="muted">
                  ใบแจ้งหนี้ {syncedInvoices.map((v) => v.invoice_id).join(', ')} จะถูกปรับยอดตามค่าบริการใหม่
                  {syncedInvoices.some((v) => v.status === 'issued') &&
                    ' — มีใบที่ออกให้ลูกค้าไปแล้ว ต้องส่งใบใหม่ให้ลูกค้าด้วย'}
                </p>
              )}
              {untouchedInvoices.length > 0 && (
                <p className="muted">
                  ใบ {untouchedInvoices.map((v) => v.invoice_id).join(', ')} (แบ่งงวด/รายครั้ง/รับเงินแล้ว)
                  ระบบจะไม่แก้ยอดให้ แต่จะขึ้นป้าย "แพ็คเกจไม่ตรง" ให้ไปตรวจเอง
                </p>
              )}
              {assigneeMismatch && (
                <p className="muted">
                  ผู้รับผิดชอบ {assignee.first_name} {assignee.last_name} ({POSITION_LABELS[assignee.position]})
                  ไม่ตรงกับตำแหน่งที่บริการใหม่ต้องการ
                </p>
              )}
              <p className="muted">กะที่นัดไว้แล้วไม่เปลี่ยนตาม — ถ้าจำนวนครั้งของแพ็คเกจใหม่ต่างจากเดิม ให้เพิ่ม/ยกเลิกกะเองที่หน้าเคส</p>
            </div>
            <footer className="modal-foot">
              <button type="button" className="btn" autoFocus onClick={() => setConfirmingService(false)}>
                กลับไปแก้
              </button>
              <button type="button" className="btn primary" disabled={saving} onClick={save}>
                ยืนยันเปลี่ยนแพ็คเกจ
              </button>
            </footer>
          </div>
        </div>
      )}
    </>
  );
}

/** ต่อเคส: หมวดที่คัดลอกจากรอบก่อนแบบพับ — บรรทัดเดียวบอกว่าคัดลอกอะไรมา กด "แก้" แล้วกางเป็นช่องกรอกเต็ม */
function CopiedRow({ title, summary, onOpen }) {
  return (
    <div className="renew-copied">
      <div>
        <strong>{title}</strong>
        <span className="muted">{summary}</span>
      </div>
      <button type="button" className="btn tiny" onClick={onOpen}>แก้</button>
    </div>
  );
}
