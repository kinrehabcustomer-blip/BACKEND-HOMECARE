export const POSITION_LABELS = {
  caregiver: 'CG',
  assistant_nurse: 'NA',
  practical_nurse: 'PN',
  nurse: 'RN',   // พยาบาลวิชาชีพ — ใช้ตัวย่อ RN ให้ตรงกับระดับพนักงานในตารางราคาแพ็คเกจ
  therapist: 'นักกายภาพบำบัด',
  occupational_therapist: 'นักกิจกรรมบำบัด',
  speech_therapist: 'นักแก้ไขการพูด',
  unassigned: 'ว่าง', // ยังไม่ได้กำหนดตำแหน่ง — ต้องตรงกับ POSITIONS ใน server/src/employees/schema.js
  manager: 'ผู้จัดการ',
  hr: 'HR',
  // Admin HC (ชื่อเดิม "แอดมิน") = สิทธิ์เท่าผู้จัดการทุกอย่าง ยกเว้นเรื่องเงิน (ค่าจ้าง/กำไร/รอบจ่าย/รายได้บริษัท)
  // คีย์ยังเป็น 'admin' — เปลี่ยนแค่ป้าย ข้อมูลพนักงานเดิมไม่ต้องย้าย
  admin: 'Admin HC',
  finance: 'การเงิน',     // เข้าได้เฉพาะใบแจ้งหนี้ · ค่าตอบแทนพนักงาน · รายได้บริษัท
  nurse_lead: 'หัวหน้าพยาบาล', // สายสำนักงาน — ดูงานคลินิกทุกสาขา ไม่เห็นเรื่องเงิน (ดร. 8 พ.ย. 2569)
  super_admin: 'Super Admin', // ผู้ดูแลระบบสูงสุด — สิทธิ์ครบ และตั้ง/แก้ Super Admin ได้คนเดียว
  partner_lead: 'หัวหน้าพาร์ทเนอร์', // ผู้รับเหมาช่วงรายครั้ง (21 พ.ย. 2569) — สร้างจากตั้งค่าระบบ › พาร์ทเนอร์ ไม่ใช่ฟอร์ม HR
};

/** ผู้เขียนรายงาน "ชื่อ (ตำแหน่ง)" — ไม่ซ้ำคำเมื่อชื่อบัญชีคือชื่อตำแหน่งเอง (เช่น บัญชี "Super Admin") */
export function reportAuthor(r) {
  const name = r?.reported_by_name ?? '—';
  const pos = POSITION_LABELS[r?.reported_by_position];
  return pos && pos !== name ? `${name} (${pos})` : name;
}

/**
 * สายบำบัด — ทั้งสามตำแหน่งทำงานเหมือนกันทุกข้อ (รับเคสกายภาพได้ · ไม่มีระดับในตารางราคา ·
 * เปิดรับแบบประเมินจากญาติ) · ต้องตรงกับ THERAPY_POSITIONS ใน server/src/employees/schema.js
 * ซึ่งเป็นตัวคุมทั้ง CHECK ของฐานข้อมูลและตำแหน่งที่ออกลิงก์ประเมินได้
 */
export const THERAPY_POSITIONS = ['therapist', 'occupational_therapist', 'speech_therapist'];

/** กลุ่มพนักงาน — back = สายสำนักงาน · front = ที่เหลือทั้งหมด (ออกไปดูแลผู้รับบริการจริง)
    ต้องตรงกับ BACK_POSITIONS / FRONT_POSITIONS ใน server/src/employees/schema.js */
export const BACK_POSITIONS = ['super_admin', 'manager', 'hr', 'admin', 'finance', 'nurse_lead'];
/** กลุ่มที่สาม — หัวหน้าพาร์ทเนอร์ (หน้าจอ /partner ของตัวเอง) ไม่ใช่ทั้ง back และ front */
export const PARTNER_POSITIONS = ['partner_lead'];
export const FRONT_POSITIONS = Object.keys(POSITION_LABELS).filter((p) => !BACK_POSITIONS.includes(p) && !PARTNER_POSITIONS.includes(p));

/**
 * ระดับพนักงานในตารางราคา -> ตำแหน่งของพนักงานที่ตรงกับระดับนั้น
 * (สายบำบัดไม่มีระดับ ใช้ตำแหน่งสายบำบัดทั้งชุดเป็นเกณฑ์แทน — ดู positionsForCase)
 */
export const TIER_POSITIONS = {
  CG: ['caregiver'],
  NA: ['assistant_nurse'],
  PN: ['practical_nurse'],
  RN: ['nurse'],
};

/**
 * ตำแหน่งที่ "ควรจะ" รับเคสนี้ — คืน null ถ้ายังบอกไม่ได้ (ยังไม่เลือกบริการ) = ไม่ต้องกรองใคร
 * ใช้เป็นตัวกรองรายชื่อตอนจับคู่ ไม่ใช่กฎบังคับ: พยาบาลลงไปทำงานระดับต่ำกว่าได้จริง
 * หน้าเว็บจึงต้องเปิดทางให้ดูทุกตำแหน่งได้เสมอ
 */
export function positionsForCase({ service_kind, physio_package_id, pkg_staff_tier }) {
  if (service_kind === 'physio' || physio_package_id) return THERAPY_POSITIONS;
  return TIER_POSITIONS[pkg_staff_tier] ?? null;
}

/** ลำดับขั้นสายดูแล ต่ำ → สูง (CG < NA < PN < RN) — สายบำบัดไม่มีขั้น */
export const TIER_LADDER = ['caregiver', 'assistant_nurse', 'practical_nurse', 'nurse'];

/**
 * ตำแหน่งที่สูงกว่าระดับที่ลูกค้าซื้อ ซึ่งส่งไปดูแลแทนได้ — null ถ้าไม่มี (RN · กายภาพ · ยังไม่เลือกบริการ)
 * ผู้ใช้ขอ 19 ธ.ค. 2569: "ลูกค้าซื้อ NA แต่เราให้ PN หรือ RN ไปดูแลแทน ระบบจะเพิ่มพนักงานไม่ได้"
 * ช่องเลือกพนักงานโชว์กลุ่มนี้แยกไว้ใต้คนที่ตรงแพ็กเกจ · ตำแหน่งที่ต่ำกว่ายังเลือกไม่ได้
 * ค่าจ้างและค่าบริการยังคิดตามแพ็กเกจที่ลูกค้าซื้อ (ผู้ใช้เคาะ 19 ธ.ค. 2569) — ไม่มีอะไรฝั่งเงินเปลี่ยน
 */
export function coverPositionsForCase(c) {
  if (c.service_kind === 'physio' || c.physio_package_id) return null;
  const want = TIER_POSITIONS[c.pkg_staff_tier];
  if (!want) return null;
  const up = TIER_LADDER.slice(TIER_LADDER.indexOf(want[0]) + 1);
  return up.length ? up : null;
}

/** ป้าย "PN แทน NA" ของคนที่ไปดูแลแทน — null ถ้าตำแหน่งตรงแพ็กเกจหรือไม่ได้อยู่ในกลุ่มที่ไปแทน */
export function coverText(c, position) {
  if (!c || !coverPositionsForCase(c)?.includes(position)) return null;
  return `${POSITION_LABELS[position]} แทน ${c.pkg_staff_tier}`;
}

export const EMPLOYMENT_TYPE_LABELS = {
  fulltime: 'ประจำ',
  parttime: 'พาร์ทไทม์',
  contract: 'สัญญาจ้าง',
  daily: 'รายวัน',
};

export const STATUS_LABELS = {
  active: 'ทำงานอยู่',
  probation: 'ทดลองงาน',
  on_leave: 'ลาพัก',
  suspended: 'พักงาน',
  resigned: 'ลาออกแล้ว',
};

export const GENDER_LABELS = { male: 'ชาย', female: 'หญิง', other: 'อื่นๆ' };

/** สถานะแฟ้มผู้รับการดูแล */
export const PATIENT_STATUS_LABELS = {
  active: 'กำลังดูแล',
  inactive: 'พักการดูแล',
};

export const TITLE_LABELS = {
  mr: 'นาย',
  mrs: 'นาง',
  miss: 'นางสาว',
  boy: 'เด็กชาย',
  girl: 'เด็กหญิง',
};

export const BLOOD_TYPE_LABELS = { A: 'A', B: 'B', AB: 'AB', O: 'O' };

export const MARITAL_STATUS_LABELS = {
  single: 'โสด',
  married: 'สมรส',
  divorced: 'หย่า',
  widowed: 'หม้าย',
};

export const CASE_STATUS_LABELS = {
  unassigned: 'ยังไม่จับคู่พนักงาน',
  assigned: 'จับคู่แล้ว/รอเริ่ม',
  in_progress: 'กำลังให้บริการ',
  closed: 'ปิดเคส',
  cancelled: 'ยกเลิก',
};

/**
 * สถานะที่แสดงของเคสที่จับคู่แล้ว — คิดจากวันเริ่ม/วันสิ้นสุดที่กรอก ไม่มีปุ่ม "เริ่มให้บริการ" แล้ว
 * (ดร.ธงชัย 28 ต.ค. 2569) · ต้องตรงกับ CASE_STAGE_SQL ใน server/src/cases/repo.js
 *   ยังไม่ถึงวันเริ่ม = รอเริ่ม (ไม่ได้กรอกวันเริ่ม = รอเริ่ม จนกว่ากะแรกจะเช็คอิน)
 *   ถึงวันเริ่มแล้ว = กำลังให้บริการ · ถึงวันสิ้นสุดแล้ว (นับวันนั้นด้วย) = รอยืนยันปิดเคส
 */
export const CASE_STAGE_LABELS = {
  // ยังไม่มีพนักงาน KIN แต่ส่งนัดให้บริษัทพาร์ทเนอร์แล้ว (11 ธ.ค. 2569 · server CASE_STAGE_SQL.partner)
  partner: 'ส่งให้พาร์ทเนอร์',
  pending_start: 'รอเริ่ม',
  active: 'กำลังให้บริการ',
  awaiting_close: 'รอยืนยันปิดเคส',
};

/** สถานะที่แสดงบนจอ { key, label } — key ใช้เป็นคลาส badge (case-<key>) · สถานะอื่นใช้ของ DB ตามเดิม */
export function caseStage(c, today = todayTH()) {
  if (c?.status === 'unassigned' && c?.partner_name) return { key: 'partner', label: CASE_STAGE_LABELS.partner };
  if (c?.status !== 'assigned' && c?.status !== 'in_progress') {
    return { key: c?.status, label: CASE_STATUS_LABELS[c?.status] ?? c?.status };
  }
  /* ใช้ครบแพ็กแล้ว (server คิดให้ใน pack_used_up · 19 ธ.ค. 2569) = รอยืนยันปิดเคส แม้ยังไม่ถึงวันสิ้นสุด */
  if (c.pack_used_up) return { key: 'awaiting_close', label: CASE_STAGE_LABELS.awaiting_close };
  const pending = c.start_date ? c.start_date > today : c.status === 'assigned';
  const key = pending ? 'pending_start' : c.end_date && c.end_date <= today ? 'awaiting_close' : 'active';
  return { key, label: CASE_STAGE_LABELS[key] };
}

/** ตัวเลือกในช่องกรองสถานะของหน้าเคส — แทน assigned/in_progress ด้วยสถานะตามวันที่ ให้ตรงกับป้ายในตาราง */
export const CASE_STATUS_FILTER_LABELS = {
  unassigned: CASE_STATUS_LABELS.unassigned,
  ...CASE_STAGE_LABELS,
  closed: CASE_STATUS_LABELS.closed,
  cancelled: CASE_STATUS_LABELS.cancelled,
};

export const INVOICE_STATUS_LABELS = {
  draft: 'ร่าง',
  issued: 'ออกใบแล้ว',
  paid: 'ชำระแล้ว',
  cancelled: 'ยกเลิก',
};

/**
 * ประเภทใบลดหนี้/เพิ่มหนี้ — ต้องตรงกับ ADJUSTMENT_REASONS ฝั่ง server (invoices/schema.js)
 * หนี้สูญตัดได้ไม่เกินยอดค้างและไม่มีการคืนเงิน (server ตรวจซ้ำ)
 */
export const ADJUSTMENT_REASON_OPTIONS = {
  credit: [
    ['discount', 'ส่วนลด'],
    ['correction', 'แก้ไขราคาที่ผิด'],
    ['not_rendered', 'ไม่ได้ให้บริการ'],
    ['bad_debt', 'ตัดหนี้สูญ (ลูกค้าไม่จ่าย)'],
    ['other', 'อื่น ๆ'],
  ],
  debit: [
    ['extra_service', 'บริการ/รายการเพิ่ม'],
    ['correction', 'แก้ไขราคาที่ผิด'],
    ['other', 'อื่น ๆ'],
  ],
};
export const ADJUSTMENT_REASON_LABELS = Object.fromEntries(
  [...ADJUSTMENT_REASON_OPTIONS.credit, ...ADJUSTMENT_REASON_OPTIONS.debit],
);

/**
 * ใบนี้พิมพ์/ส่งเป็น "ใบเสร็จรับเงิน" ได้ไหม — ต้องปิดยอดแล้ว และมีเงินรับมาจริงหลังหักเงินคืน (ตรวจ 11 พ.ย. 2569)
 * ใบที่ปิดเพราะตัดหนี้สูญ/ลดหนี้จนเหลือ 0 โดยไม่ได้รับเงิน (หรือรับแล้วคืนหมด) สถานะเป็น paid ก็จริง
 * แต่เดิมพิมพ์ออกมาเป็นใบเสร็จ "รับชำระแล้ว 0.00" ทั้งเอกสาร ลิงก์ลูกค้า และใบฝ่ายการเงิน — ไม่มีการรับเงินให้เป็นหลักฐาน
 * server ใช้เกณฑ์เดียวกันตอนส่ง LINE (billKind ใน invoices/share.js)
 */
export const isPaidReceipt = (item) => item?.status === 'paid' && Number(item?.paid_amount ?? 0) > 0;
/** ปิดยอดแล้วแต่ไม่มีเงินรับจริง (ตัดหนี้สูญ / ลดหนี้เต็มจำนวน / รับแล้วคืนหมด) */
export const isClosedWithoutPayment = (item) => item?.status === 'paid' && !isPaidReceipt(item);

/** ป้ายสถานะของใบ — ใบที่ปิดด้วยหนี้สูญต้องไม่ขึ้นว่า "ชำระแล้ว" เฉย ๆ (แผนแก้ระบบการเงิน L4) */
export function invoiceStatusLabel(item) {
  if (item?.status === 'paid' && Number(item.bad_debt_amount ?? 0) > 0) return 'ปิดยอด · ตัดหนี้สูญ';
  return INVOICE_STATUS_LABELS[item?.status] ?? item?.status;
}

/** สายบริการที่เคสเลือกใช้ — คนละโมเดลราคากัน (ตารางเรท vs แพ็คเกจเหมาครั้ง) */
export const SERVICE_KIND_LABELS = {
  homecare: 'Homecare',
  physio: 'กายภาพบำบัด',
};

/**
 * ประเภทบริการของเคส ('homecare' | 'physio') — ใช้แทน "ประเภทเคส" ที่เอาออกจากหน้าเว็บแล้ว
 * เคสเก่าที่ยังไม่มี service_kind แต่ตั้งประเภทเคสเป็นกายภาพไว้ ก็นับเป็นกายภาพ (เกณฑ์เดียวกับสรุปฝั่ง server)
 */
/**
 * แพ็กกายภาพที่รวมอยู่ในเคส Homecare (bundled_physio จาก server — ซื้อมาพร้อมกัน เก็บเงินใบเดียว)
 * เคสเดียวในสายตาคนใช้: ชื่อบริการต่อท้ายแพ็ก และยอดรวม = ค่า Homecare + ค่าแพ็ก (ตรงกับยอดในใบแจ้งหนี้)
 */
export const bundledPhysioText = (c) =>
  (c?.bundled_physio ?? [])
    .map((b) => `กายภาพ ${b.name ?? ''}${b.sessions && !String(b.name ?? '').includes(`${b.sessions} ครั้ง`) ? ` · ${b.sessions} ครั้ง` : ''}`.trim())
    .join(' · ') || null;
export const totalFee = (c) => {
  const extra = (c?.bundled_physio ?? []).reduce((s, b) => s + Number(b.fee ?? 0), 0);
  return c?.fee == null && extra === 0 ? null : Number(c?.fee ?? 0) + extra;
};

/**
 * "× 2 เดือน" / "× 2 สัปดาห์" / "× 2 แพ็ก" ของเคสที่ซื้อหลายแพ็ก (cases.pkg_quantity · 17 พ.ย. 2569) — แพ็กเดียว = null
 * physio_sessions / physio_duration_months ที่ server ส่งมาเป็นยอดรวมทุกแพ็กแล้ว
 */
export function packQtyText(c) {
  const n = Math.trunc(Number(c?.pkg_quantity));
  if (!(n > 1)) return null;
  if (c.physio_package_id || c.physio_package_name) return `× ${n} แพ็ก`;
  return `× ${n} ${{ monthly: 'เดือน', weekly: 'สัปดาห์', daily: 'วัน' }[c.format_category] ?? 'แพ็ก'}`;
}

/** จำนวนครั้งของแพ็กกายภาพ — ซื้อหลายแพ็กเขียน "รวม 20 ครั้ง" ให้ไม่สับสนกับจำนวนในชื่อแพ็ก ("แพ็ก 10 ครั้ง") */
export const physioSessionsText = (c) =>
  c?.physio_sessions ? `${packQtyText(c) ? 'รวม ' : ''}${c.physio_sessions} ครั้ง` : null;

export const serviceKindOf = (c) =>
  c?.service_kind === 'physio' || c?.physio_package_id != null || c?.case_type === 'physiotherapy'
    ? 'physio'
    : 'homecare';

/**
 * ค่าภาษา (อังกฤษ) ของ Homecare — บวกเพิ่มจากราคาในตารางเรท ทุกแพ็คเกจ ตามหมวดของรูปแบบบริการ
 * รายวัน 500 · รายสัปดาห์ 3,500 · รายเดือน 10,000 — หมวดที่ไม่มีในนี้ = ไม่มีตัวเลือกค่าภาษา
 */
export const ENGLISH_SURCHARGE = { daily: 500, weekly: 3500, monthly: 10000 };

/** สถานะกะของพนักงานภาคสนาม (คำนวณตอนอ่านจากฝั่ง server — ดู withVisitState) */
export const VISIT_STATE_LABELS = {
  scheduled: 'รอเช็คอิน',
  working: 'กำลังทำงาน',
  done: 'เสร็จแล้ว',
  stale: 'ค้างเช็คเอาท์',
  missed: 'ขาดงาน',
  cancelled: 'ยกเลิก',
};

/** เวลาแบบ HH:MM (โซนเครื่องผู้ใช้) จาก timestamp เช็คอิน/เอาท์ */
export const timeText = (value) =>
  value ? new Date(value).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }) : '—';

/** สถานะการอนุมัติค่าจ้างของกะ (case_visits.pay_status) */
export const PAY_STATUS_LABELS = {
  pending: 'รออนุมัติ',
  approved: 'อนุมัติแล้ว',
  rejected: 'ไม่อนุมัติ',
};

/**
 * เปิดปฏิทินของช่อง <input type="date"> เมื่อกดที่ไหนก็ได้ในช่อง
 *
 * ปริยายของเบราว์เซอร์คือปฏิทินเปิดเฉพาะตอนกดโดนไอคอนเล็กๆ ท้ายช่อง (กว้างราว 14px)
 * ส่วนที่เหลือของช่องกดแล้วได้แค่เคอร์เซอร์กระพริบ ซึ่งคนส่วนใหญ่อ่านว่า "กดไม่ได้"
 * แล้วก็ไปพิมพ์เอง — ซึ่งบนเครื่องที่ตั้งค่าเป็น mm/dd/yyyy คือทางลัดไปสู่การกรอกวันสลับเดือน
 *
 * showPicker ต้องการ user activation ซึ่งการกดถือว่าผ่านอยู่แล้ว · ครอบ try ไว้เพราะ
 * บางเบราว์เซอร์/บางบริบท (iframe ที่ไม่มีสิทธิ์) โยน error แทนที่จะเงียบ — ปล่อยผ่านได้
 * เพราะอย่างแย่ที่สุดก็แค่กลับไปเป็นพฤติกรรมเดิมของเบราว์เซอร์
 */
export function openDatePicker(e) {
  try {
    e.currentTarget.showPicker?.();
  } catch {
    /* เบราว์เซอร์ไม่ให้เปิดเอง — ไอคอนของมันยังกดได้ตามปกติ */
  }
}

/** ประวัติการทำรายการของเคส (case_events.event) */
export const CASE_EVENT_LABELS = {
  created: 'เปิดเคส',
  edited: 'แก้ข้อมูล',
  assigned: 'จับคู่พนักงาน',
  unassigned: 'ถอดพนักงาน',
  started: 'เริ่มให้บริการ',
  closed: 'ปิดเคส',
  cancelled: 'ยกเลิกเคส',
  reopened: 'เปิดเคสใหม่',
  renewed: 'ต่อเคส',
  physio_addon: 'แพ็กกายภาพเสริม',
  visit_adjusted: 'แก้กะ',
  visit_edited: 'แก้นัดหมายกะ',
  visit_removed: 'ลบกะ',
  pay_approved: 'อนุมัติค่าจ้าง',
  pay_rejected: 'ไม่อนุมัติค่าจ้าง',
  pay_released: 'ปล่อยค่าจ้าง',
  pay_shares: 'ส่วนแบ่งค่าจ้าง',
};

/**
 * วัน + เวลา จากช่องเวลาที่ฐานข้อมูลเก็บเป็นข้อความ 'YYYY-MM-DD HH:MM:SS' (เวลา UTC)
 *
 * ต้องเติม 'Z' ให้เอง — สตริงที่ไม่มีโซนเวลา เบราว์เซอร์อ่านเป็น "เวลาเครื่อง"
 * ประวัติที่บันทึกตอนบ่ายสองจะกลายเป็นเจ็ดโมงเช้า ซึ่งอ่านแล้วสรุปเหตุการณ์ผิดลำดับได้
 * ค่าที่มีโซนมาแล้ว (TIMESTAMPTZ ที่ผ่าน JSON) ปล่อยผ่านตามเดิม
 */
/**
 * วันเวลาที่บันทึกไว้ในฐานข้อมูล -> ข้อความอ่านออก (เช่น '19 ส.ค. 2569 16:57')
 *
 * ค่าที่ "ไม่มีโซนเวลาต่อท้าย" คือเวลาไทยอยู่แล้ว — ทุกคอลัมน์เวลาแบบข้อความในระบบนี้
 * ถูกเขียนด้วย to_char(now() AT TIME ZONE 'Asia/Bangkok', ...) (ดู schema.sql)
 * จึงต้องอ่านตามตัวอักษรตรงๆ ห้ามแปลงโซนเวลาซ้ำ
 *
 * ของเดิมเติม 'Z' ให้ค่าพวกนี้ (สมัยที่ทั้งระบบยังเก็บเป็น UTC) แล้วให้เบราว์เซอร์แปลงเป็นเวลาไทยอีกที
 * = บวกเกินไป 7 ชั่วโมงทุกครั้ง · ประวัติการทำรายการที่เกิดตอน 16:57 จึงขึ้นว่า 23:57
 * ซึ่งเป็นตัวเลขที่เอาไปเทียบกับอะไรไม่ได้เลย และเป็นบันทึกที่ต้องใช้ตอบว่าใครทำอะไรตอนไหน
 */
export const stampText = (value) => {
  if (!value) return '—';

  if (typeof value === 'string') {
    const naive = /^([0-9]{4}-[0-9]{2}-[0-9]{2})[ T]([0-9]{2}:[0-9]{2})/.exec(value);
    const hasZone = /[Zz]$|[+-][0-9]{2}:?[0-9]{2}$/.test(value.trim());
    if (naive && !hasZone) return `${formatDate(naive[1])} ${naive[2]}`;
  }

  // มีโซนเวลามาด้วย (TIMESTAMPTZ เช่น เวลาเช็คอิน) — ให้เบราว์เซอร์แปลงเป็นเวลาเครื่องตามปกติ
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
};

/** ชั่วโมง:นาที จากจำนวนนาที (เช่น 90 -> '1 ชม. 30 น.') */
export function durationText(minutes) {
  if (minutes == null) return '—';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h && `${h} ชม.`, m && `${m} น.`].filter(Boolean).join(' ') || '0 น.';
}

/**
 * ระยะทางเป็นข้อความที่อ่านแล้วรู้ทันทีว่าไกลแค่ไหน
 *
 * เกินหนึ่งกิโลเมตรให้เป็น กม. — "6288 ม." ต้องหารในหัวก่อนถึงจะรู้ว่าคือ 6 กว่ากิโล
 * ซึ่งเป็นตัวเลขที่ผู้จัดการต้องตัดสินใจจากมันทันทีว่าเช็คอินนี้ผิดปกติจริงไหม
 * ต่ำกว่านั้นคงหน่วยเมตรไว้ เพราะหลักสิบเมตรคือช่วงที่ตัดสินว่า "อยู่หน้าบ้าน" หรือ "อยู่ปากซอย"
 */
export function distanceText(meters) {
  if (meters == null) return '—';
  return meters >= 1000 ? `${(meters / 1000).toFixed(1)} กม.` : `${Math.round(meters)} ม.`;
}

/**
 * ป้ายเตือนตำแหน่งแบบสั้น — ย่อเฉพาะตอนแสดง ข้อความเต็มในฐานข้อมูลไม่เปลี่ยน (server my/routes.js)
 * ของเดิม "เข้า: เคสยังไม่ตั้งพิกัด · ออก: เคสยังไม่ตั้งพิกัด" ยาวจนป้ายขึ้นสามบรรทัด
 * → เหตุเดียวกันทั้งเข้าและออกพูดครั้งเดียว ("เคสไม่มีพิกัด") · ต่างกันคงคำว่าเข้า/ออกไว้
 */
const LOCATION_REASON_SHORT = { 'เคสยังไม่ตั้งพิกัด': 'เคสไม่มีพิกัด', 'ไม่ได้ส่งตำแหน่ง': 'ไม่ส่งตำแหน่ง' };
export function locationNoteText(v) {
  if (!v?.location_flagged) return '';
  if (!v.location_note) return 'นอกพื้นที่';
  const parts = v.location_note.split(' · ').map((p) => {
    const m = p.match(/^(เข้า|ออก): (.*)$/);
    const why = m ? m[2] : p;
    return { side: m?.[1] ?? '', why: LOCATION_REASON_SHORT[why] ?? why };
  });
  if (parts.every((p) => p.why === parts[0].why)) return parts[0].why;
  return parts.map((p) => (p.side ? `${p.side} ${p.why}` : p.why)).join(' · ');
}

/**
 * อายุ (ปี) จากวันเกิด — คืน null ถ้าไม่มีวันเกิดหรือวันที่ใช้ไม่ได้
 * ใช้คำนวณสดเสมอแทนการอ่านเลขอายุที่เก็บไว้ เพราะเลขที่กรอกเมื่อปีก่อนจะผิดไปเรื่อยๆ
 */
export function ageFromBirthDate(birthDate) {
  if (!birthDate) return null;

  const born = new Date(birthDate);
  if (Number.isNaN(born.getTime())) return null;

  const now = new Date();
  let age = now.getFullYear() - born.getFullYear();
  const monthDiff = now.getMonth() - born.getMonth();
  // ยังไม่ถึงวันเกิดปีนี้ = ยังไม่ครบอีกปี
  if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < born.getDate())) age -= 1;

  return age >= 0 && age <= 130 ? age : null;
}

/** จำนวนเต็มไม่ต้องมีทศนิยม (฿20,000) แต่ถ้ามีเศษสตางค์ต้องครบสองหลัก (฿18,500.50) */
export const formatBaht = (value) => {
  if (value == null) return '—';

  const n = Number(value);
  return `฿${n.toLocaleString('th-TH', {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
};

export const formatDate = (value) =>
  value ? new Date(value).toLocaleDateString('th-TH', { dateStyle: 'medium' }) : '—';

/**
 * "วันนี้" ตามเวลาไทย รูปแบบ 'YYYY-MM-DD' — ใช้ทุกครั้งที่ส่งวันที่ขึ้นไปบันทึกที่ server
 *
 * `new Date().toISOString()` เป็น UTC ซึ่งช้ากว่าเวลาไทย 7 ชั่วโมง ทุกอย่างที่ทำระหว่าง
 * เที่ยงคืนถึงตีเจ็ดจึงถูกลงวันที่เป็น "เมื่อวาน" (ปิดเคสตีสองของวันที่ 1 ได้วันสิ้นสุดเป็นวันที่ 31
 * ของเดือนก่อน) ฝั่ง server แก้เรื่องนี้ไปแล้วด้วย TODAY() ที่บวกออฟเซ็ตไทย — ฝั่งนี้ต้องใช้เกณฑ์เดียวกัน
 * ไม่งั้นวันที่ที่หน้าเว็บส่งไปกับวันที่ที่ server เติมให้เองจะเป็นคนละวันในช่วงเวลานั้น
 */
export const todayTH = () => new Date(Date.now() + 7 * 3.6e6).toISOString().slice(0, 10);
/** เวลาตอนนี้โซนไทย 'HH:MM' — ค่าเริ่มต้นของ "เวลาบันทึก" ในฟอร์มรายงาน (ไม่ขึ้นกับโซนเวลาของเครื่อง) */
export const nowTH = () => new Date(Date.now() + 7 * 3.6e6).toISOString().slice(11, 16);

/** ตัวเลขเงินบนเอกสาร — ทศนิยม 2 ตำแหน่งเสมอ ไม่มีสัญลักษณ์บาท (เช่น 12,000.00) */
export const amountText = (value) =>
  Number(value ?? 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** วันที่แบบราชการบนเอกสาร: 22-07-2569 (วัน-เดือน-พ.ศ.) */
export function docDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}-${mm}-${d.getFullYear() + 543}`;
}

const THAI_DIGITS = ['ศูนย์', 'หนึ่ง', 'สอง', 'สาม', 'สี่', 'ห้า', 'หก', 'เจ็ด', 'แปด', 'เก้า'];
const THAI_PLACES = ['', 'สิบ', 'ร้อย', 'พัน', 'หมื่น', 'แสน'];

/**
 * อ่านจำนวนเต็มเป็นภาษาไทย ตามหลักการอ่านเลขไทย
 *  - หลักสิบ: 1 อ่าน "สิบ" (ไม่ใช่ "หนึ่งสิบ") · 2 อ่าน "ยี่สิบ"
 *  - หลักหน่วยที่มีหลักอื่นนำหน้า: 1 อ่าน "เอ็ด" (ยี่สิบเอ็ด, หนึ่งร้อยเอ็ด)
 *  - เกินล้าน: ตัดเป็นก้อนล้านแล้ววนอ่านซ้ำ (หนึ่งล้านสองแสน…)
 */
function readThaiInteger(n) {
  if (n === 0) return 'ศูนย์';
  if (n >= 1_000_000) {
    const high = readThaiInteger(Math.floor(n / 1_000_000));
    const low = n % 1_000_000;
    return `${high}ล้าน${low ? readThaiInteger(low) : ''}`;
  }

  const s = String(n);
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const digit = Number(s[i]);
    const place = s.length - i - 1; // 0 = หลักหน่วย
    if (digit === 0) continue;

    if (place === 0) out += digit === 1 && s.length > 1 ? 'เอ็ด' : THAI_DIGITS[digit];
    else if (place === 1) out += digit === 1 ? 'สิบ' : `${digit === 2 ? 'ยี่' : THAI_DIGITS[digit]}สิบ`;
    else out += THAI_DIGITS[digit] + THAI_PLACES[place];
  }
  return out;
}

/** จำนวนเงินเป็นตัวหนังสือไทยสำหรับกำกับบนใบเสร็จ เช่น 12000 -> "หนึ่งหมื่นสองพันบาทถ้วน" */
export function bahtText(value) {
  const rounded = Math.round(Number(value ?? 0) * 100) / 100;
  const baht = Math.floor(rounded);
  const satang = Math.round((rounded - baht) * 100);

  if (satang === 0) return `${readThaiInteger(baht)}บาทถ้วน`;
  return `${readThaiInteger(baht)}บาท${readThaiInteger(satang)}สตางค์`;
}

/** '01' -> 'มกราคม' */
export const MONTH_LABELS = {
  '01': 'มกราคม', '02': 'กุมภาพันธ์', '03': 'มีนาคม', '04': 'เมษายน',
  '05': 'พฤษภาคม', '06': 'มิถุนายน', '07': 'กรกฎาคม', '08': 'สิงหาคม',
  '09': 'กันยายน', '10': 'ตุลาคม', '11': 'พฤศจิกายน', '12': 'ธันวาคม',
};

/** '2026' -> '2569' (ปีในระบบเก็บเป็น ค.ศ. แต่คนไทยอ่าน พ.ศ.) */
export const toBuddhistYear = (year) => String(Number(year) + 543);

/** ข้อความบอกช่วงเวลาที่กำลังดูอยู่ */
/** 'YYYY-MM' -> 'ส.ค. 2569' — รับสตริงเดือนแบบที่ฐานข้อมูลกับ <input type="month"> ใช้ */
export const monthText = (ym) =>
  new Date(`${ym}-01T00:00:00`).toLocaleDateString('th-TH', { month: 'short', year: 'numeric' });

export function formatPeriod(year, month) {
  if (!year) return 'ทุกช่วงเวลา';
  if (!month) return `ปี ${toBuddhistYear(year)}`;
  return `${MONTH_LABELS[month]} ${toBuddhistYear(year)}`;
}
