-- ตารางหลัก: พนักงาน
-- employee_id (เช่น EMP-0001) เป็น PRIMARY KEY และเป็นกุญแจเดียวที่ระบบใช้อ้างอิงพนักงานในทุกโมดูล
CREATE TABLE IF NOT EXISTS employees (
  employee_id             TEXT PRIMARY KEY,
  first_name              TEXT NOT NULL,
  last_name               TEXT NOT NULL,
  nickname                TEXT,
  national_id             TEXT UNIQUE,
  phone                   TEXT,
  email                   TEXT,
  gender                  TEXT CHECK (gender IN ('male', 'female', 'other')),
  birth_date              TEXT,
  address                 TEXT,

  position                TEXT NOT NULL CHECK (position IN ('caregiver', 'assistant_nurse', 'practical_nurse', 'nurse', 'therapist', 'occupational_therapist', 'speech_therapist', 'manager', 'hr', 'admin')),
  employment_type         TEXT NOT NULL DEFAULT 'fulltime' CHECK (employment_type IN ('fulltime', 'parttime', 'contract', 'daily')),
  status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'probation', 'on_leave', 'suspended', 'resigned')),

  hire_date               TEXT,
  resign_date             TEXT,

  emergency_contact_name  TEXT,
  emergency_contact_phone TEXT,
  note                    TEXT,

  -- เก็บเป็น TEXT รูปแบบ 'YYYY-MM-DD HH:MM:SS' (เวลาไทย) ให้ JSON ที่ส่งออกหน้าตาเหมือนเดิมกับตอนใช้ SQLite
  -- เดิมเก็บเป็น UTC ซึ่งเหลื่อมกับระบบเช็คอินที่ใช้เวลาไทย — ดูบล็อกท้ายไฟล์
  created_at              TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at              TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_employees_status   ON employees (status);
CREATE INDEX IF NOT EXISTS idx_employees_position ON employees (position);
CREATE INDEX IF NOT EXISTS idx_employees_name     ON employees (first_name, last_name);

-- รายการตำแหน่ง: สายดูแล (CG, NA, PN, RN) + สายบำบัด (กายภาพ, กิจกรรมบำบัด, แก้ไขการพูด)
--                 + สายสำนักงาน (ผู้จัดการ, HR, แอดมิน)
-- ตาราง employees ถูกสร้างไปแล้วในฐานข้อมูลเดิม (CHECK ด้านบนไม่ถูกแตะ) จึงต้อง drop/add constraint ตรงนี้
--
-- สามตำแหน่งสายบำบัดใช้กติกาชุดเดียวกันทุกข้อ: รับเคสกายภาพได้, ไม่มีระดับในตารางราคา,
-- และเปิดรับแบบประเมินจากญาติ — ดู THERAPY_POSITIONS ใน server/src/employees/schema.js
-- ที่เป็นรายการต้นทางของทั้งสามที่ (ตัวกรองตอนจับคู่เคส และ REVIEW_POSITIONS)
ALTER TABLE employees DROP CONSTRAINT IF EXISTS employees_position_check;
-- ตำแหน่ง Admin IPD เลิกใช้แล้ว (2026-10-20) — ใครที่เคยตั้งไว้ย้ายเป็น Admin HC ('admin') ตามที่ผู้ใช้เลือก
-- ต้องย้ายก่อน ADD CONSTRAINT ด้านล่าง ไม่งั้นแถวเดิมไม่ผ่าน CHECK แล้ว migrate ล้มทั้งไฟล์
UPDATE employees SET position = 'admin' WHERE position = 'admin_ipd';
ALTER TABLE employees ADD CONSTRAINT employees_position_check
  CHECK (position IN ('caregiver', 'assistant_nurse', 'practical_nurse', 'nurse',
                      'therapist', 'occupational_therapist', 'speech_therapist',
                      'manager', 'hr', 'admin', 'finance', 'super_admin',
                      -- หัวหน้าพยาบาล (ดร.ธงชัย 8 พ.ย. 2569) — สายสำนักงาน เห็นงานคลินิก ไม่เห็นเรื่องเงิน
                      'nurse_lead',
                      'unassigned',
                      -- หัวหน้าพาร์ทเนอร์ (ผู้รับเหมาช่วงรายครั้ง · 21 พ.ย. 2569 · server/src/partners/)
                      'partner_lead'));  -- "ว่าง" = ยังไม่ได้กำหนดตำแหน่ง (นำเข้ารายชื่อ 28 ต.ค. 2569)

-- ใบรับรอง / ใบประกอบวิชาชีพ ผูกกับพนักงานผ่าน employee_id
CREATE TABLE IF NOT EXISTS employee_certificates (
  certificate_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id    TEXT NOT NULL REFERENCES employees (employee_id) ON DELETE CASCADE ON UPDATE CASCADE,
  name           TEXT NOT NULL,
  issuer         TEXT,
  issued_date    TEXT,
  expiry_date    TEXT,
  created_at     TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_certificates_employee ON employee_certificates (employee_id);

-- ชื่อภาษาอังกฤษ (ใช้กับเอกสาร/ใบรับรองที่เป็นภาษาอังกฤษ) — ไม่บังคับกรอก
ALTER TABLE employees ADD COLUMN IF NOT EXISTS first_name_en TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS last_name_en  TEXT;

-- ประวัติการศึกษา — ข้อความอิสระหลายบรรทัด (วุฒิ / สถาบัน / ปีที่จบ)
ALTER TABLE employees ADD COLUMN IF NOT EXISTS education TEXT;

-- รูปใบรับรอง (ถ่าย/สแกนมา) — เก็บไบนารีไว้ใน DB เลย ไม่ต้องพึ่งบริการเก็บไฟล์ภายนอก
-- ฝั่งเบราว์เซอร์ย่อรูปก่อนส่ง (ด้านยาวสุด 1600px, JPEG) ไฟล์จริงจึงเหลือราว 100–300 KB
ALTER TABLE employee_certificates ADD COLUMN IF NOT EXISTS image_data BYTEA;
ALTER TABLE employee_certificates ADD COLUMN IF NOT EXISTS image_mime TEXT;
ALTER TABLE employee_certificates ADD COLUMN IF NOT EXISTS image_size INTEGER;

-- ผลงานของพนักงาน (โปรไฟล์) — รูปผลงานพร้อมคำอธิบาย ผูกกับ employee_id
CREATE TABLE IF NOT EXISTS employee_portfolio (
  portfolio_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id  TEXT NOT NULL REFERENCES employees (employee_id) ON DELETE CASCADE ON UPDATE CASCADE,
  title        TEXT NOT NULL,
  description  TEXT,
  image_data   BYTEA NOT NULL,   -- ผลงานต้องมีรูปเสมอ ไม่งั้นไม่มีอะไรให้ดู
  image_mime   TEXT NOT NULL,
  image_size   INTEGER NOT NULL,
  created_at   TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_portfolio_employee ON employee_portfolio (employee_id);

-- ---------- ระบบเข้าสู่ระบบ ----------
-- เพิ่มทีหลังด้วย ALTER เพราะตาราง employees ถูกสร้างไปแล้ว (CREATE TABLE IF NOT EXISTS ข้างบนจะไม่แตะของเดิม)
ALTER TABLE employees ADD COLUMN IF NOT EXISTS password_hash        TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS role                 TEXT NOT NULL DEFAULT 'staff' CHECK (role IN ('admin', 'staff'));
ALTER TABLE employees ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT TRUE;
-- ยังใช้รหัสเริ่มต้นอยู่ไหม (ตรวจครั้งเดียวตอนเข้าสู่ระบบ · lib/auth.js markDefaultPassword · 21 พ.ย. 2569)
-- NULL = ยังไม่ตรวจ · TRUE = บังคับตั้งรหัสใหม่ · FALSE = ตั้งเองแล้ว ไม่ตรวจอีก
ALTER TABLE employees ADD COLUMN IF NOT EXISTS uses_default_password BOOLEAN;
-- ฐานที่เคยรันรุ่นแรก (NOT NULL DEFAULT FALSE) — ทุกแถวเป็น FALSE = ไม่มีใครถูกบังคับ · แปลงครั้งเดียวให้ตรวจใหม่ (lib/auth.js normalizeDefaultPasswordColumn)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'employees'
               AND column_name = 'uses_default_password' AND is_nullable = 'NO') THEN
    ALTER TABLE employees ALTER COLUMN uses_default_password DROP DEFAULT;
    ALTER TABLE employees ALTER COLUMN uses_default_password DROP NOT NULL;
    UPDATE employees SET uses_default_password = NULL WHERE uses_default_password = FALSE;
  END IF;
END $$;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS temp_password_encrypted TEXT;
-- เวลาที่รหัสผ่านถูกเปลี่ยนล่าสุด — token ที่ออกก่อนหน้านี้ถือว่าใช้ไม่ได้แล้ว (ดู requireAuth)
-- ไม่มีค่า = ยังไม่เคยเปลี่ยนตั้งแต่มีคอลัมน์นี้ ซึ่งแปลว่าไม่มีอะไรต้องเพิกถอน
ALTER TABLE employees ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS last_login_at        TEXT;

-- อีเมลคือ username จึงต้องไม่ซ้ำ — เทียบแบบไม่สนตัวพิมพ์ใหญ่เล็ก
-- ใช้ partial index เพราะพนักงานที่ยังไม่มีอีเมลมีได้หลายคน (NULL ไม่ชนกัน) เขาใช้รหัสพนักงาน login ชั่วคราวได้
CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_email_unique
  ON employees (lower(email))
  WHERE email IS NOT NULL;

-- ---------- ลูกค้า / ผู้รับบริการ ----------
-- customer_id (เช่น CUS-0001) เป็น PRIMARY KEY ที่ใช้อ้างอิงลูกค้าทั้งระบบ
CREATE TABLE IF NOT EXISTS customers (
  customer_id      TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  gender           TEXT CHECK (gender IN ('male', 'female', 'other')),
  age              INTEGER CHECK (age BETWEEN 0 AND 130),
  phone            TEXT,
  address          TEXT,
  note             TEXT,

  created_at       TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at       TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_customers_name ON customers (name);

-- ข้อมูลลูกค้าเพิ่มเติม — เพิ่มด้วย ALTER เพราะตาราง customers ถูกสร้างไปแล้ว (CREATE TABLE IF NOT EXISTS ข้างบนไม่แตะของเดิม)
-- ทุกช่องไม่บังคับกรอก: เคสส่วนใหญ่รับทางโทรศัพท์ ได้ข้อมูลมาไม่ครบตั้งแต่แรก บังคับแล้วจะเปิดเคสไม่ได้
-- ชื่อ (name) ยังเป็นช่องเดียวที่บังคับ ส่วน customer_id ระบบออกให้เอง
ALTER TABLE customers ADD COLUMN IF NOT EXISTS title            TEXT CHECK (title IN ('mr', 'mrs', 'miss', 'boy', 'girl'));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS nickname         TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS name_en          TEXT;   -- ชื่อ-นามสกุล ภาษาอังกฤษ (ใช้กับ passport/เอกสารต่างประเทศ)
ALTER TABLE customers ADD COLUMN IF NOT EXISTS national_id      TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS passport_no      TEXT;
-- วันเกิดแม่นกว่าอายุ: อายุที่เก็บเป็นตัวเลขจะเก่าลงทุกปีจนผิด ส่วนวันเกิดคำนวณอายุสดได้เสมอ
-- คอลัมน์ age เดิมยังอยู่ ใช้กับลูกค้าที่รู้แต่อายุคร่าวๆ ไม่รู้วันเกิด
ALTER TABLE customers ADD COLUMN IF NOT EXISTS birth_date       TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS nationality      TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS marital_status   TEXT CHECK (marital_status IN ('single', 'married', 'divorced', 'widowed'));

-- ช่องทางติดต่อ (phone มีอยู่แล้ว = มือถือ)
ALTER TABLE customers ADD COLUMN IF NOT EXISTS line_id          TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS email            TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS home_phone       TEXT;

-- ที่อยู่แยกส่วน — งาน homecare จัดพนักงานตามพื้นที่ ต้องกรองด้วยจังหวัด/อำเภอได้ ไม่ใช่อ่านจากที่อยู่ก้อนเดียว
-- address เดิมยังอยู่ = บ้านเลขที่/ถนน/รายละเอียดที่เหลือ
ALTER TABLE customers ADD COLUMN IF NOT EXISTS province         TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS district         TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS subdistrict      TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS postal_code      TEXT;

-- ข้อมูลสุขภาพ "ไม่เก็บที่ลูกค้า (ผู้ว่าจ้าง)" — ย้ายไปอยู่ที่แฟ้มผู้รับการดูแล (patients) เท่านั้น
-- การลบคอลัมน์ทั้ง 6 ย้ายไปอยู่ท้ายไฟล์ หลังขั้นตอนย้ายข้อมูลเข้า patients (ตาราง patients
-- ถูกสร้างหลังบล็อกนี้ ถ้าลบตรงนี้จะไม่มีที่ให้ย้ายข้อมูลไปก่อน — ดูหัวข้อ "ย้ายข้อมูลก่อนลบ" ท้ายไฟล์)

-- ผู้ดูแล/ญาติที่ติดต่อได้ — แยกชื่อกับเบอร์เหมือนตาราง employees เพื่อให้กดโทรจากเบอร์ตรงๆ ได้
ALTER TABLE customers ADD COLUMN IF NOT EXISTS emergency_contact_name  TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS emergency_contact_phone TEXT;

ALTER TABLE customers ADD COLUMN IF NOT EXISTS occupation       TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS customer_type    TEXT;   -- ข้อความอิสระ ยังไม่ตายตัวว่าแบ่งกลุ่มลูกค้ายังไง
ALTER TABLE customers ADD COLUMN IF NOT EXISTS referral_source  TEXT;   -- รู้จักผ่านช่องทางไหน (ใช้ดูว่าการตลาดช่องทางไหนได้ผล)

-- เลขบัตรประชาชนซ้ำ = สร้างลูกค้าคนเดิมซ้ำสองรอบ (มักเกิดตอนเปิดเคสแล้วสร้างลูกค้าอัตโนมัติ)
-- partial index เพราะลูกค้าที่ยังไม่ได้กรอกเลขบัตรมีได้หลายคน (NULL ไม่ชนกัน)
CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_national_id
  ON customers (national_id) WHERE national_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_customers_province ON customers (province);

-- ---------- ผู้รับการดูแล (Patient) ----------
-- แฟ้ม "คนที่ถูกดูแล" แยกจาก customers ("คนที่ว่าจ้าง/จ่ายเงิน") — ลูกค้าหนึ่งคนดูแลได้หลายคน (พ่อ+แม่)
-- จึงต้องเป็นตารางของตัวเอง ไม่ใช่คัดลอกประวัติลงทุกเคส เปิดเคสรอบใหม่ก็อ้างแฟ้มเดิมได้
-- customer_id เป็น FK แบบ SET NULL: เปลี่ยนผู้ว่าจ้างได้ และลบลูกค้าแล้วแฟ้มผู้รับบริการไม่หายตาม
-- เก็บเฉพาะข้อมูล "คงที่" (ตัวตน/โรคประจำตัว/แพ้ยา/ที่อยู่) — อาการ/ADL ที่เปลี่ยนตามเวลาอยู่ที่เคส/การประเมิน
CREATE TABLE IF NOT EXISTS patients (
  patient_id   TEXT PRIMARY KEY,
  customer_id  TEXT REFERENCES customers (customer_id) ON DELETE SET NULL ON UPDATE CASCADE,

  name         TEXT NOT NULL,
  title        TEXT CHECK (title IN ('mr', 'mrs', 'miss', 'boy', 'girl')),
  nickname     TEXT,
  name_en      TEXT,
  gender       TEXT CHECK (gender IN ('male', 'female', 'other')),
  national_id  TEXT,
  passport_no  TEXT,
  birth_date   TEXT,   -- วันเกิดแม่นกว่าอายุ (อายุที่เก็บเป็นตัวเลขจะเก่าลงทุกปี) — คำนวณอายุสดจากตรงนี้
  age          INTEGER CHECK (age BETWEEN 0 AND 130),  -- ใช้เมื่อรู้แต่อายุคร่าวๆ ไม่รู้วันเกิด
  nationality  TEXT,

  -- ความสัมพันธ์กับผู้ว่าจ้าง เช่น 'บิดา'/'มารดา' เมื่อผู้จ้างเป็นลูก
  relation_to_customer TEXT,

  -- การแพทย์เชิงคงที่ (อาการปัจจุบัน/อุปกรณ์ที่เปลี่ยนได้ อยู่ที่เคส ไม่ใช่ที่นี่)
  medical_history TEXT,   -- โรคประจำตัว
  allergies       TEXT,   -- แพ้ยา — พนักงานต้องเห็นก่อนเข้าเคส (แพ้อาหารอยู่ที่ food_allergies)
  blood_type      TEXT CHECK (blood_type IN ('A', 'B', 'AB', 'O')),
  medical_rights  TEXT,   -- สิทธิการรักษา

  -- ที่อยู่สถานที่ดูแล — อาจต่างจากที่อยู่ผู้ว่าจ้าง
  address      TEXT,
  subdistrict  TEXT,
  district     TEXT,
  province     TEXT,
  postal_code  TEXT,

  -- ญาติ/ผู้ติดต่อกรณีฉุกเฉิน (ที่ตัวผู้รับบริการ — อาจไม่ใช่คนเดียวกับผู้ว่าจ้าง)
  emergency_contact_name     TEXT,
  emergency_contact_phone    TEXT,
  emergency_contact_relation TEXT,

  -- active = กำลังดูแล/พร้อมใช้บริการ, inactive = พักการดูแล
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  note   TEXT,

  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_patients_customer ON patients (customer_id);
CREATE INDEX IF NOT EXISTS idx_patients_name     ON patients (name);
CREATE INDEX IF NOT EXISTS idx_patients_status   ON patients (status);
-- เลขบัตรซ้ำ = สร้างแฟ้มผู้รับบริการคนเดิมซ้ำ; partial index เพราะผู้รับบริการที่ยังไม่กรอกเลขบัตรมีได้หลายคน
CREATE UNIQUE INDEX IF NOT EXISTS idx_patients_national_id
  ON patients (national_id) WHERE national_id IS NOT NULL;

-- เอาสถานะ 'deceased' (เสียชีวิต) ออก — ย้ายแถวเดิมที่เป็น deceased ไปเป็น 'inactive' ก่อนแล้วค่อยเปลี่ยน constraint
-- (ทำก่อน drop/add เสมอ ไม่งั้น constraint ใหม่จะปฏิเสธแถวเดิมที่ยังเป็น deceased)
UPDATE patients SET status = 'inactive' WHERE status = 'deceased';
ALTER TABLE patients DROP CONSTRAINT IF EXISTS patients_status_check;
ALTER TABLE patients ADD CONSTRAINT patients_status_check
  CHECK (status IN ('active', 'inactive'));

-- น้ำหนัก/ส่วนสูง อยู่ที่แฟ้มผู้รับบริการ (ย้ายมาจากเคส) — เพิ่มด้วย ALTER เพราะตาราง patients ถูกสร้างไปแล้ว
ALTER TABLE patients ADD COLUMN IF NOT EXISTS weight_kg DOUBLE PRECISION CHECK (weight_kg > 0);
ALTER TABLE patients ADD COLUMN IF NOT EXISTS height_cm DOUBLE PRECISION CHECK (height_cm > 0);

-- แยก "แพ้อาหาร" ออกจาก allergies ที่เดิมเก็บรวมกัน — คนละเรื่องกันในทางปฏิบัติ
-- (แพ้ยาเป็นเรื่องของการให้ยา/พยาบาล · แพ้อาหารเป็นเรื่องของการเตรียมอาหาร คนละคนที่ต้องรู้)
-- ข้อมูลเดิมยังอยู่ในช่องแพ้ยาทั้งก้อน แยกอัตโนมัติไม่ได้เพราะเป็นข้อความอิสระ ต้องให้คนมาแยกเอง
ALTER TABLE patients ADD COLUMN IF NOT EXISTS food_allergies TEXT;

-- ความสัมพันธ์ของผู้ว่าจ้างกับผู้รับบริการ เช่น 'บุตร' (ผู้ว่าจ้างเป็นลูกของผู้รับบริการ) — กรอกตรงส่วนผู้ว่าจ้าง
-- กลับด้านกับ relation_to_customer เดิม (ผู้รับบริการเป็นอะไรกับผู้ว่าจ้าง) จึงแยกคอลัมน์ ไม่ปนกับข้อมูลเก่า
-- relation_to_customer เลิกกรอกแล้ว เก็บไว้ให้ดูย้อนหลังเท่านั้น
ALTER TABLE patients ADD COLUMN IF NOT EXISTS employer_relation TEXT;

-- ---------- เคส (งานดูแลผู้รับบริการหนึ่งราย) ----------
CREATE TABLE IF NOT EXISTS cases (
  case_id       TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  case_type     TEXT NOT NULL CHECK (case_type IN (
                  'elderly_care', 'bedridden_care', 'post_op_care', 'physiotherapy',
                  'wound_care', 'hospital_watch', 'medical_escort', 'other')),

  -- ผู้รับบริการ (โมดูลผู้รับบริการยังไม่มี จึงเก็บไว้ในเคสไปก่อน)
  client_name   TEXT NOT NULL,
  client_phone  TEXT,
  address       TEXT,

  -- วงจรเคส: 'unassigned' = ยังไม่จับคู่พนักงาน, 'assigned' = จับคู่แล้ว/รอเริ่ม,
  -- 'in_progress' = กำลังให้บริการ, 'closed' = ปิดเคส (จบปกติ), 'cancelled' = ยกเลิก
  status        TEXT NOT NULL DEFAULT 'unassigned'
                CHECK (status IN ('unassigned', 'assigned', 'in_progress', 'closed', 'cancelled')),

  -- พนักงานที่รับเคส — อ้างอิงด้วย employee_id ตามหลักของทั้งระบบ
  -- ลบพนักงานถาวรแล้วเคสไม่หายตาม แต่กลับไปเป็น 'ยังไม่จับคู่' ให้หาคนใหม่
  assigned_to   TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  assigned_at   TEXT,
  started_at    TEXT,   -- เวลาที่กดเริ่มให้บริการจริง (เข้าสถานะ in_progress)
  closed_at     TEXT,
  cancelled_at  TEXT,   -- เวลาที่ยกเลิกเคส
  cancel_reason TEXT,   -- เหตุผลที่ยกเลิก (เช่น ลูกค้าเปลี่ยนใจ, หาพนักงานไม่ได้)

  start_date    TEXT,
  end_date      TEXT,
  note          TEXT,

  created_at    TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at    TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),

  -- กันข้อมูลขัดแย้งกันเองในระดับฐานข้อมูล: สถานะที่ยัง "ทำงานอยู่" ต้องสอดคล้องกับการมีพนักงาน
  -- 'จับคู่แล้ว'/'กำลังให้บริการ' ต้องมีพนักงาน, 'ยังไม่จับคู่' ต้องไม่มี
  -- 'ปิดเคส'/'ยกเลิก' เป็นสถานะปลายทาง เก็บพนักงานเดิมไว้เป็นประวัติได้ (ไม่บังคับ)
  CONSTRAINT case_status_matches_assignee CHECK (
    (status IN ('assigned', 'in_progress') AND assigned_to IS NOT NULL) OR
    (status = 'unassigned' AND assigned_to IS NULL) OR
    (status IN ('closed', 'cancelled'))
  )
);

CREATE INDEX IF NOT EXISTS idx_cases_status      ON cases (status);
CREATE INDEX IF NOT EXISTS idx_cases_assigned_to ON cases (assigned_to);
CREATE INDEX IF NOT EXISTS idx_cases_type        ON cases (case_type);

-- ค่าจ้างที่ได้รับจากเคสนี้ (บาท) — ไม่บังคับกรอก เพราะบางเคสยังตกลงราคาไม่จบตอนเปิดเคส
ALTER TABLE cases ADD COLUMN IF NOT EXISTS fee DOUBLE PRECISION;

-- ลูกค้าที่เคสนี้ให้บริการ — เคส "คัดลอก" ข้อมูลลูกค้ามาเก็บไว้ในตัวเอง (client_name, patient_age ฯลฯ)
-- ไม่ใช่อ่านสดจากตาราง customers เพราะข้อมูลลูกค้าเปลี่ยนได้ แต่เคสที่ปิดไปแล้วต้องคงข้อมูล ณ วันให้บริการไว้
-- ลบลูกค้าแล้วเคสไม่หาย แค่ขาดการเชื่อมโยง (ข้อมูลที่คัดลอกไว้ยังอยู่ครบ)
ALTER TABLE cases ADD COLUMN IF NOT EXISTS customer_id TEXT
  REFERENCES customers (customer_id) ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX IF NOT EXISTS idx_cases_customer ON cases (customer_id);

-- ผู้รับการดูแลของเคสนี้ (แฟ้มถาวรใน patients) — ต่างจาก customer_id ที่เป็น "ผู้ว่าจ้าง"
-- SET NULL แบบเดียวกับ customer_id: ลบแฟ้มผู้รับบริการแล้วเคสไม่หาย ข้อมูลผู้รับบริการที่คัดลอกไว้ในเคสยังอยู่
ALTER TABLE cases ADD COLUMN IF NOT EXISTS patient_id TEXT
  REFERENCES patients (patient_id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS idx_cases_patient ON cases (patient_id);

-- ---------- รายละเอียดผู้รับบริการ ----------
-- (client_name = ชื่อผู้รับบริการ, client_phone = เบอร์ติดต่อญาติ, address = ที่อยู่สถานที่ดูแล — มีอยู่แล้วด้านบน)
ALTER TABLE cases ADD COLUMN IF NOT EXISTS patient_gender    TEXT CHECK (patient_gender IN ('male', 'female', 'other'));
ALTER TABLE cases ADD COLUMN IF NOT EXISTS patient_age       INTEGER CHECK (patient_age BETWEEN 0 AND 130);
ALTER TABLE cases ADD COLUMN IF NOT EXISTS weight_kg         DOUBLE PRECISION CHECK (weight_kg > 0);
ALTER TABLE cases ADD COLUMN IF NOT EXISTS height_cm         DOUBLE PRECISION CHECK (height_cm > 0);
ALTER TABLE cases ADD COLUMN IF NOT EXISTS medical_history   TEXT;  -- โรคประจำตัว
ALTER TABLE cases ADD COLUMN IF NOT EXISTS current_symptoms  TEXT;  -- อาการปัจจุบัน
ALTER TABLE cases ADD COLUMN IF NOT EXISTS medical_devices   TEXT;  -- อุปกรณ์/สายต่างๆ (สายให้อาหาร, สายสวนปัสสาวะ ฯลฯ)
ALTER TABLE cases ADD COLUMN IF NOT EXISTS care_goal         TEXT;  -- จุดประสงค์ของญาติในการดูแล

-- ---------- รายละเอียดการใช้บริการ ----------
-- เก็บเป็นข้อความอิสระ เพราะเป็น "ความสะดวก" ไม่ใช่วันเวลาที่ตายตัว (เช่น "จันทร์-ศุกร์ หลังบ่าย 2")
ALTER TABLE cases ADD COLUMN IF NOT EXISTS service_start_preference TEXT;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS nurse_call_preference    TEXT;

-- ---------- ขยายวงจรเคสให้ละเอียดขึ้น: เพิ่ม 'in_progress' (กำลังให้บริการ) และ 'cancelled' (ยกเลิก) ----------
-- ตาราง cases ถูกสร้างไปแล้วในฐานข้อมูลเดิม (CHECK ด้านบนไม่ถูกแตะ) จึงต้อง drop/add constraint ที่นี่
-- คอลัมน์เวลาของสถานะใหม่ — เก็บ ณ ตอนกดเปลี่ยนสถานะ ให้ไล่ประวัติเคสได้
ALTER TABLE cases ADD COLUMN IF NOT EXISTS started_at    TEXT;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS cancelled_at  TEXT;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS cancel_reason TEXT;

ALTER TABLE cases DROP CONSTRAINT IF EXISTS cases_status_check;
ALTER TABLE cases ADD CONSTRAINT cases_status_check
  CHECK (status IN ('unassigned', 'assigned', 'in_progress', 'closed', 'cancelled'));

ALTER TABLE cases DROP CONSTRAINT IF EXISTS case_status_matches_assignee;
ALTER TABLE cases ADD CONSTRAINT case_status_matches_assignee CHECK (
  (status IN ('assigned', 'in_progress') AND assigned_to IS NOT NULL) OR
  (status = 'unassigned' AND assigned_to IS NULL) OR
  (status IN ('closed', 'cancelled'))
);

-- ---------- วันนัดให้บริการของเคส (ลงตารางว่าจะไปทำงานวันไหนบ้าง) ----------
-- ต่างจาก start_date/end_date ของเคสที่เป็น "ช่วงสัญญา" — ตารางนี้คือ "วันที่ไปจริง" ทีละครั้ง
-- เช่น แพ็คเกจกายภาพบำบัด 10 ครั้ง = จอง 10 แถวในตารางนี้ (คนละวัน)
-- ลบเคสแล้ววันนัดหายตาม (CASCADE) เพราะวันนัดไม่มีความหมายถ้าไม่มีเคส
CREATE TABLE IF NOT EXISTS case_visits (
  visit_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id    TEXT NOT NULL REFERENCES cases (case_id) ON DELETE CASCADE ON UPDATE CASCADE,
  visit_date TEXT NOT NULL,  -- 'YYYY-MM-DD'

  -- scheduled = นัดไว้, done = ไปมาแล้ว, cancelled = วันนั้นไม่ได้ไป (เก็บไว้เป็นประวัติ ไม่ลบทิ้ง)
  status     TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'done', 'cancelled')),
  note       TEXT,

  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_case_visits_case ON case_visits (case_id);
CREATE INDEX IF NOT EXISTS idx_case_visits_date ON case_visits (visit_date);
-- เคยมี unique (case_id, visit_date) ตรงนี้ ("กดวันเดิมซ้ำ = ยกเลิกนัด") — ถูกปลดไปแล้วท้ายไฟล์
-- ตอนขึ้นระบบกะ เพราะวันเดียวมีได้หลายกะ/หลายคน จึงลบคำสั่งสร้างทิ้ง ไม่ใช่แค่ DROP ทีหลัง
-- ไม่งั้นรันซ้ำรอบถัดไปจะสร้าง index กลับมาบนข้อมูลที่มีวันซ้ำแล้ว แล้วล้มทั้งไฟล์ (23505)

-- ---------- ข้อมูลสำหรับออกบิล (เก็บที่ลูกค้า = ผู้จ่ายเงิน) ----------
ALTER TABLE customers ADD COLUMN IF NOT EXISTS tax_id          TEXT;  -- เลขผู้เสียภาษี (นิติบุคคล 13 หลัก)
ALTER TABLE customers ADD COLUMN IF NOT EXISTS payment_terms   TEXT;  -- เช่น 'เงินสด', 'เครดิต 30 วัน' — ใช้คิดวันครบกำหนด
ALTER TABLE customers ADD COLUMN IF NOT EXISTS billing_address TEXT;  -- ที่อยู่ออกใบเสร็จ ว่าง = ใช้ที่อยู่หลัก

-- ---------- ใบแจ้งหนี้ (1 เคส = 1 ใบ) ----------
-- ธุรกิจไม่ได้จด VAT จึงไม่มีช่องภาษี — มีแค่ ยอดก่อนลด → ส่วนลด → ยอดสุทธิ
--
-- ทุกช่องที่ขึ้นต้นด้วย bill_to_* กับ service_description/amount เป็น "สำเนา ณ วันออกใบ"
-- ไม่ใช่การอ่านสดจากลูกค้า/เคส เพราะใบที่ส่งให้ลูกค้าไปแล้วต้องไม่เปลี่ยนตามข้อมูลต้นทางที่ถูกแก้ทีหลัง
CREATE TABLE IF NOT EXISTS invoices (
  invoice_id      TEXT PRIMARY KEY,          -- INV-0001

  -- ลบเคส/ลูกค้าแล้วใบแจ้งหนี้ต้องไม่หาย (เป็นเอกสารการเงิน) — ข้อมูลที่คัดลอกไว้ยังอยู่ครบ
  case_id         TEXT REFERENCES cases (case_id)         ON DELETE SET NULL ON UPDATE CASCADE,
  customer_id     TEXT REFERENCES customers (customer_id) ON DELETE SET NULL ON UPDATE CASCADE,

  issue_date      TEXT NOT NULL,             -- 'YYYY-MM-DD'
  due_date        TEXT,                      -- ว่าง = ไม่กำหนด (จ่ายทันที)
  paid_at         TEXT,

  -- draft = ร่าง แก้ได้/ลบได้ · issued = ออกใบแล้ว ส่งให้ลูกค้าแล้ว · paid = ชำระแล้ว · cancelled = ยกเลิก
  -- "เกินกำหนด" ไม่เก็บเป็นสถานะ เพราะคำนวณจาก issued + วันครบกำหนดที่ผ่านมาแล้วได้ตอนอ่าน
  status          TEXT NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft', 'issued', 'paid', 'cancelled')),

  -- สำเนาผู้จ่าย ณ วันออกใบ
  bill_to_name    TEXT NOT NULL,
  bill_to_tax_id  TEXT,
  bill_to_address TEXT,

  -- สำเนารายการบริการและราคา ณ วันออกใบ
  service_description TEXT NOT NULL,
  amount          DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (amount >= 0),   -- ยอดก่อนลด
  discount        DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (discount >= 0),
  total           DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (total >= 0),    -- ยอดสุทธิที่ต้องจ่าย

  payment_method  TEXT,
  note            TEXT,

  created_at      TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at      TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

-- พนักงานที่ทำธุรกรรม — เก็บทั้งรหัส (ไว้ทำรายงาน) และชื่อ ณ ตอนนั้น (ไว้พิมพ์ลงเอกสาร)
-- ต้องเก็บชื่อไว้ด้วย ไม่อ่านสดจากตารางพนักงาน เพราะใบที่ออกไปแล้วต้องคงชื่อผู้ทำรายการเดิม
-- แม้พนักงานจะเปลี่ยนชื่อหรือลาออกไปแล้ว (และคนอื่นมาเปิดพิมพ์ทีหลังก็ต้องไม่ขึ้นชื่อตัวเอง)
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS issued_by      TEXT
  REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS issued_by_name TEXT;
-- ผู้รับชำระเงิน (อาจเป็นคนละคนกับผู้ออกใบ) — ใช้เป็นผู้ลงนามบนใบเสร็จ
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS paid_by        TEXT
  REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS paid_by_name   TEXT;
-- ผู้ยกเลิกใบ + เหตุผล — ยกเลิกใบที่ออกแล้วเท่ากับเลิกเก็บเงินก้อนนั้น ต้องตอบได้ว่าใครสั่งและทำไม
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_by      TEXT
  REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_by_name TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_at      TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancel_reason     TEXT;

-- ผู้ยกเลิกใบ + เหตุผล (ดร.ธงชัยเคาะ 8 พ.ย. 2569 "แก้เลย" · ตรวจบั๊กรอบ 8 พ.ย. ข้อ C1)
-- ของเดิมใบที่รับเงินมาแล้วถูกยกเลิกได้โดยไม่เหลือร่องรอยว่าใครสั่งและเพราะอะไร
-- เก็บชื่อไว้ด้วยเหตุผลเดียวกับ issued_by_name — คนยกเลิกอาจลาออกหรือเปลี่ยนชื่อไปแล้ว
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_at      TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_by      TEXT
  REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_by_name TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancel_reason     TEXT;

-- เพดานการเรียกของหน้าสาธารณะ เก็บรวมทุก instance (Codex ข้อ 11 · ดู lib/rateLimit.js)
CREATE TABLE IF NOT EXISTS public_rate_limits (
  bucket       TEXT PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL DEFAULT now(),
  hits         INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices (customer_id);
CREATE INDEX IF NOT EXISTS idx_invoices_case     ON invoices (case_id);
CREATE INDEX IF NOT EXISTS idx_invoices_status   ON invoices (status);
CREATE INDEX IF NOT EXISTS idx_invoices_issued   ON invoices (issue_date);

-- OTP สำหรับรีเซ็ตรหัสผ่าน — เก็บเป็น hash เหมือนรหัสผ่าน คนที่อ่าน DB ได้ก็เอาไปใช้ไม่ได้
CREATE TABLE IF NOT EXISTS password_reset_otps (
  otp_id      INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees (employee_id) ON DELETE CASCADE ON UPDATE CASCADE,
  code_hash   TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_otps_employee ON password_reset_otps (employee_id, used_at);

-- login ที่ผิดล่าสุด — ใช้ล็อกการเดารหัสผ่านต่ออีเมล (ดู auth/routes.js) เก็บอีเมลตัวพิมพ์เล็กตามที่ผู้ใช้พิมพ์
-- ไม่ผูก FK กับ employees: อีเมลที่ไม่มีบัญชีก็ต้องถูกนับเหมือนกัน ไม่งั้นบอกใบ้ได้ว่าอีเมลไหนมีจริง
CREATE TABLE IF NOT EXISTS login_failures (
  failure_id  INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email_key   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_login_failures_email ON login_failures (email_key, created_at);
CREATE INDEX IF NOT EXISTS idx_login_failures_created ON login_failures (created_at);

-- ---------- แพ็คเกจบริการ (โมเดลตารางเรท: เกรด × รูปแบบบริการ × ระดับพนักงาน CG/NA/PN) ----------
-- เลิกใช้โมเดลเดิม (packages: ชื่อ+ราคา+ส่วนลด) แล้ว — แต่ไม่ลบทิ้ง
-- การเก็บเข้ากรุ (เปลี่ยนชื่อเป็น packages_archived) ให้ผลเท่ากันกับโค้ดที่ไม่ได้ใช้มันแล้ว
-- ต่างกันตรงที่ถ้าวันหนึ่งต้องย้อนดูว่าเคสเก่าผูกกับแพ็คเกจอะไร ยังมีของให้ดู (ดูท้ายไฟล์)
-- cases.package_id ก็คงไว้ด้วยเหตุผลเดียวกัน — เป็นตัวเชื่อมเดียวที่เหลือของข้อมูลชุดนั้น

-- เกรดการดูแล (ระดับความยากของเคส) — เช่น เกรด 1 ผู้สูงอายุทั่วไป, เกรด 2 NG tube/ดูดเสมหะ, เกรด 3 ติดเตียง
CREATE TABLE IF NOT EXISTS pkg_grades (
  grade_id    INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at  TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

-- รูปแบบบริการ — เช่น 'รายวัน 12 ชม.', 'รายเดือน 24 ชม. ไม่มีวันหยุด'
-- category ใช้จัดกลุ่มแสดงผล; graded=false = เรทเดียวใช้ร่วมทุกเกรด (รายวัน/สัปดาห์), true = แยกราคาตามเกรด (รายเดือน)
CREATE TABLE IF NOT EXISTS pkg_service_formats (
  format_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        TEXT NOT NULL,
  category    TEXT NOT NULL DEFAULT 'monthly' CHECK (category IN ('daily', 'weekly', 'monthly')),
  graded      BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at  TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

-- ราคาแต่ละช่องของตาราง: (รูปแบบ, เกรด, ระดับพนักงาน) -> ค่าบริการ + ค่าตอบแทน
-- grade_id = NULL สำหรับรูปแบบที่ไม่อิงเกรด (รายวัน/สัปดาห์) — เรทเดียวใช้ทุกเกรด
-- available=false = ช่องที่ให้บริการระดับนี้ไม่ได้ (ช่องเทาในตาราง เช่น CG ทำเคสติดเตียงไม่ได้)
-- ส่วนต่าง% = (customer_price - staff_pay)/customer_price*100 คำนวณตอนอ่าน ไม่เก็บซ้ำ
CREATE TABLE IF NOT EXISTS pkg_rates (
  rate_id        INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  format_id      INTEGER NOT NULL REFERENCES pkg_service_formats (format_id) ON DELETE CASCADE,
  grade_id       INTEGER REFERENCES pkg_grades (grade_id) ON DELETE CASCADE,
  staff_tier     TEXT NOT NULL CHECK (staff_tier IN ('CG', 'NA', 'PN', 'RN')),
  customer_price DOUBLE PRECISION CHECK (customer_price >= 0),
  staff_pay      DOUBLE PRECISION CHECK (staff_pay >= 0),
  available      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at     TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

-- หนึ่งช่องต่อหนึ่ง (รูปแบบ, เกรด, ระดับ) — แยก 2 index เพราะ NULL ใน UNIQUE ปกติไม่ชนกัน
CREATE UNIQUE INDEX IF NOT EXISTS idx_rates_graded
  ON pkg_rates (format_id, grade_id, staff_tier) WHERE grade_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_rates_ungraded
  ON pkg_rates (format_id, staff_tier) WHERE grade_id IS NULL;

-- เคสอ้างอิงเรทที่เลือก: เกรด + รูปแบบ + ระดับพนักงาน — ค่าบริการถูก "คัดลอก" เป็น fee ตอนเปิดเคส
-- ลบเกรด/รูปแบบแล้วเคสไม่หาย แค่ขาดการเชื่อมโยง (fee ที่คัดลอกไว้ยังอยู่)
ALTER TABLE cases ADD COLUMN IF NOT EXISTS pkg_grade_id  INTEGER REFERENCES pkg_grades (grade_id) ON DELETE SET NULL;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS pkg_format_id INTEGER REFERENCES pkg_service_formats (format_id) ON DELETE SET NULL;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS pkg_staff_tier TEXT CHECK (pkg_staff_tier IN ('CG', 'NA', 'PN', 'RN'));

-- ---------- เพิ่มระดับพนักงาน RN (พยาบาลวิชาชีพ) เป็นระดับที่ 4 ต่อจาก CG/NA/PN ----------
-- ตาราง pkg_rates และคอลัมน์ cases.pkg_staff_tier ถูกสร้างไปแล้วบนฐานเดิม (CHECK inline ด้านบนจึงไม่ถูกแตะ)
-- ต้อง drop/add constraint ตรงนี้ เหมือนที่ทำกับ position/status/case_type ก่อนหน้า
ALTER TABLE pkg_rates DROP CONSTRAINT IF EXISTS pkg_rates_staff_tier_check;
ALTER TABLE pkg_rates ADD CONSTRAINT pkg_rates_staff_tier_check
  CHECK (staff_tier IN ('CG', 'NA', 'PN', 'RN'));

ALTER TABLE cases DROP CONSTRAINT IF EXISTS cases_pkg_staff_tier_check;
ALTER TABLE cases ADD CONSTRAINT cases_pkg_staff_tier_check
  CHECK (pkg_staff_tier IN ('CG', 'NA', 'PN', 'RN'));

-- [homecare] ลูกค้าขอพนักงานที่สื่อสารภาษาอังกฤษได้ — บวกค่าภาษาเข้า fee (รายวัน +500 / รายเดือน +10,000)
-- เก็บเป็นธงไว้ ไม่ใช่แค่บวกเลขเข้า fee เฉยๆ — เปิดแก้เคสทีหลังต้องรู้ว่าตัวเลขนั้นรวมค่าภาษาไว้แล้ว
ALTER TABLE cases ADD COLUMN IF NOT EXISTS pkg_english BOOLEAN NOT NULL DEFAULT false;

-- ---------- แพ็คเกจกายภาพบำบัด (โมเดลคนละแบบกับ Homecare) ----------
-- Homecare = ตารางเรท (เกรด × รูปแบบ × ระดับพนักงาน) คิดเป็นรายวัน/เดือน
-- กายภาพ  = แพ็คเกจเหมาจำนวนครั้ง ซื้อยกแพ็ค มีราคาเดิมขีดฆ่า + ราคาโปรโมชัน
-- ตกเฉลี่ย (บาท/ครั้ง) = special_price / sessions คำนวณตอนอ่าน ไม่เก็บซ้ำ (กันตัวเลขขัดกันเอง)
CREATE TABLE IF NOT EXISTS physio_packages (
  physio_package_id SERIAL PRIMARY KEY,
  name              TEXT NOT NULL,
  -- จำนวนครั้งที่ใช้บริการได้ในแพ็คเกจ — ต้องมากกว่า 0 เพราะเป็นตัวหารของ "ตกเฉลี่ย"
  sessions          INTEGER NOT NULL CHECK (sessions > 0),
  -- ระยะเวลาที่ใช้สิทธิ์ได้ (เดือน) — ว่างได้ เช่น แพ็คทดลองครั้งเดียวไม่มีกำหนด
  duration_months   INTEGER CHECK (duration_months > 0),
  -- ราคาเต็มก่อนลด (ตัวขีดฆ่า) — ว่างได้ ถ้าแพ็คนั้นไม่ได้ตั้งเป็นโปรโมชัน
  original_price    DOUBLE PRECISION CHECK (original_price >= 0),
  special_price     DOUBLE PRECISION NOT NULL CHECK (special_price >= 0),
  -- ปิดขายชั่วคราวโดยไม่ต้องลบทิ้ง (ลบแล้วประวัติราคาหาย)
  active            BOOLEAN NOT NULL DEFAULT TRUE,
  note              TEXT,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at        TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

-- ---------- ส่วนลดของแพ็คเกจ (ทั้งสองสายใช้กติกาเดียวกัน) ----------
-- กรอกได้ทั้งเป็น % หรือเป็นจำนวนเงิน — ถ้ากรอก % ไว้จะใช้ % ก่อน (กันกรณีเผลอกรอกทั้งคู่)
-- เก็บ "ค่าที่ผู้ใช้กรอก" เท่านั้น ส่วน "ราคาสุทธิ" คำนวณตอนอ่าน ไม่เก็บซ้ำ จะได้ไม่มีวันขัดกับราคาจริง
ALTER TABLE pkg_rates ADD COLUMN IF NOT EXISTS discount_percent DOUBLE PRECISION
  CHECK (discount_percent >= 0 AND discount_percent <= 100);
ALTER TABLE pkg_rates ADD COLUMN IF NOT EXISTS discount_amount  DOUBLE PRECISION
  CHECK (discount_amount >= 0);

-- กายภาพบำบัดเก็บส่วนลดที่กรอกไว้ด้วย เพื่อให้เปิดฟอร์มแก้ทีหลังแล้วยังเห็นว่าเคยตั้งไว้กี่ %
-- (special_price ยังเป็นราคาสุทธิที่ใช้จริงเหมือนเดิม — เคสคัดลอกค่านี้ไปเป็นค่าจ้าง)
ALTER TABLE physio_packages ADD COLUMN IF NOT EXISTS discount_percent DOUBLE PRECISION
  CHECK (discount_percent >= 0 AND discount_percent <= 100);
ALTER TABLE physio_packages ADD COLUMN IF NOT EXISTS discount_amount  DOUBLE PRECISION
  CHECK (discount_amount >= 0);

-- เคสเลือกบริการได้สองสาย: Homecare (ตารางเรท เกรด×รูปแบบ×ระดับ) หรือ กายภาพ (แพ็คเกจเหมาครั้ง)
-- service_kind บอกว่าเคสใช้สายไหน — เคสเก่าที่เปิดก่อนมีระบบนี้เป็น NULL (ยังอ่านเรท Homecare เดิมได้ตามปกติ)
ALTER TABLE cases ADD COLUMN IF NOT EXISTS service_kind TEXT CHECK (service_kind IN ('homecare', 'physio'));
-- ลบแพ็คเกจกายภาพบำบัดแล้วเคสไม่หาย แค่ขาดการเชื่อมโยง (fee ที่คัดลอกไว้ตอนเปิดเคสยังอยู่) — แบบเดียวกับ pkg_format_id
ALTER TABLE cases ADD COLUMN IF NOT EXISTS physio_package_id INTEGER
  REFERENCES physio_packages (physio_package_id) ON DELETE SET NULL;

-- จำนวนแพ็กที่ลูกค้าซื้อในเคสนี้ (17 พ.ย. 2569) — รายเดือน 24 ชม. × 2 = สองเดือน · แพ็กกายภาพ 10 ครั้ง × 2 = 20 ครั้ง
-- ราคา/ค่าจ้าง/จำนวนวันหรือครั้งที่ลงนัดได้ คูณด้วยตัวนี้ · เคสเก่าทั้งหมด = 1 (ซื้อแพ็กเดียว)
-- ตัวเตรียมคอลัมน์ฝั่งโค้ดอยู่ที่ cases/addonLink.js (ensureAddonLink) — เพดานต้องตรงกับ MAX_PKG_QUANTITY
ALTER TABLE cases ADD COLUMN IF NOT EXISTS pkg_quantity INTEGER NOT NULL DEFAULT 1
  CHECK (pkg_quantity BETWEEN 1 AND 9999); -- เดิม 24 · ขยาย 30 พ.ย. 2569 (ซื้อได้ไม่จำกัด)

-- เคสที่เข้าระบบกลางทาง (19 พ.ย. 2569) — ยอดยกมาจากก่อนมีในระบบ (ตัวเตรียมฝั่งโค้ด: cases/addonLink.js)
-- carried_used = ครั้ง (กายภาพ) / วัน (Homecare) ที่ใช้ไปแล้ว · carried_paid = ลูกค้าจ่ายแล้วนอกระบบ
-- carried_staff_paid = ค่าจ้างที่จ่ายพนักงานไปแล้วนอกระบบ — ไม่สร้างนัด/รับเงิน/ปล่อยค่าจ้างย้อนหลังแทน
ALTER TABLE cases ADD COLUMN IF NOT EXISTS joined_midway BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS carried_used INTEGER NOT NULL DEFAULT 0 CHECK (carried_used >= 0);
ALTER TABLE cases ADD COLUMN IF NOT EXISTS carried_paid DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (carried_paid >= 0);
ALTER TABLE cases ADD COLUMN IF NOT EXISTS carried_staff_paid DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (carried_staff_paid >= 0);

-- เคสที่เปิดไว้ก่อนมีสองสาย แต่เลือกเรท Homecare ไว้แล้ว = เป็นเคส Homecare อยู่แล้วโดยพฤตินัย
-- ไม่เติมให้ ฟอร์มแก้ไขจะซ่อนชุด dropdown ของ Homecare แล้วเรทที่เลือกไว้จะหายไปจากสายตา
-- แตะเฉพาะแถวที่ยังว่างและมีรูปแบบบริการอยู่จริง — เคสที่ไม่ได้ระบุบริการเลยยังคงเป็น NULL ตามเดิม
UPDATE cases SET service_kind = 'homecare' WHERE service_kind IS NULL AND pkg_format_id IS NOT NULL;

-- ---------- รูปพนักงาน (รูปติดบัตร — คนละคนละรูปเดียว) ----------
-- เก็บไบนารีไว้ใน DB เหมือนรูปใบรับรอง/ผลงาน ไม่ต้องพึ่งบริการเก็บไฟล์ภายนอก
-- เป็นคอลัมน์ของ employees ไม่ใช่ตารางแยก เพราะหนึ่งคนมีได้รูปเดียว (เปลี่ยนรูป = ทับของเดิม)
-- ฝั่งเบราว์เซอร์ย่อรูปก่อนส่ง (ด้านยาวสุด 1600px, JPEG) ไฟล์จริงจึงเหลือราว 100–300 KB
ALTER TABLE employees ADD COLUMN IF NOT EXISTS photo_data BYTEA;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS photo_mime TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS photo_size INTEGER;

-- ตัวนับรหัสพนักงาน: กันเลขซ้ำแม้จะมีการลบพนักงานออกไปแล้ว
CREATE TABLE IF NOT EXISTS id_counters (
  name  TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0
);

-- ============================================================================
-- ระบบเช็คอินพนักงานภาคสนาม (homecare) — พนักงานไปทำงานที่บ้านผู้รับบริการตามวันนัด
-- ยกระดับ case_visits จาก "วันนัด" เป็น "กะงาน": แต่ละแถว = งาน 1 กะ ของพนักงาน 1 คน
-- เก็บทั้งแผน (ใครไป/เวลานัด) และของจริง (เช็คอิน/เอาท์ พิกัด รูป) ไว้บนแถวเดียวกัน
-- ============================================================================

-- ---------- พิกัดสถานที่ดูแล (สำหรับ geofence) ----------
-- snapshot ลงเคสเหมือน client_name/address — ตั้งจากหน้าจัดการเคส (geocode ที่อยู่ หรือปักหมุด)
-- ว่างได้ = ยังไม่ตั้งพิกัด เทียบระยะไม่ได้ (ตอนเช็คอินยังเก็บพิกัดดิบไว้ แต่ไม่ flag)
ALTER TABLE cases ADD COLUMN IF NOT EXISTS geo_lat DOUBLE PRECISION;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS geo_lng DOUBLE PRECISION;
-- รัศมี geofence เฉพาะเคส (เมตร) — ว่าง = ใช้ค่าปริยายของระบบ (เช่น บ้านในหมู่บ้านกว้างตั้งให้ใหญ่ขึ้นได้)
ALTER TABLE cases ADD COLUMN IF NOT EXISTS geofence_radius_m INTEGER CHECK (geofence_radius_m > 0);

-- ---------- case_visits: แผนของกะ (ใครไป + เวลานัด) ----------
-- assigned_to = พนักงานที่นัดให้ไปกะนี้ — การมอบงานจริงย้ายมาที่ระดับกะ รองรับหลายคน/หลายกะต่อเคสต่อวัน
-- (cases.assigned_to เดิมยังอยู่ = "ผู้รับผิดชอบหลัก" ของเคส)
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS assigned_to TEXT
  REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE;
-- เวลานัดเริ่ม/เลิก เก็บ 'HH:MM' (ว่างได้ = ไม่กำหนดเวลา) — ใช้แยกกะ + คำนวณเข้างานเร็ว/สายตอนอ่าน
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS planned_start TEXT;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS planned_end   TEXT;

-- ---------- พาร์ทเนอร์ (ผู้รับเหมาช่วงรายครั้ง · 21 พ.ย. 2569) — ชุดเดียวกับ server/src/partners/schema.js ----------
-- ต้องมาก่อนคำสั่งเติมเจ้าของกะด้านล่าง: กะที่ส่งให้พาร์ทเนอร์ (ยังไม่มีคน) ต้องไม่ถูกเติมเป็นผู้รับผิดชอบเคส
CREATE TABLE IF NOT EXISTS partners (
  partner_id     INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name           TEXT NOT NULL,
  contact_name   TEXT,
  phone          TEXT,
  rate_per_visit NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (rate_per_visit >= 0),
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  note           TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by     TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- โลโก้บริษัท (21 พ.ย. 2569)
ALTER TABLE partners ADD COLUMN IF NOT EXISTS logo_data BYTEA;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS logo_mime TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS logo_updated_at TIMESTAMPTZ;
-- ค่าภาษาต่อครั้ง (25 พ.ย. 2569) — บวกเพิ่มจากเรทปกติ เฉพาะกะของเคสที่ขอภาษาอังกฤษ
ALTER TABLE partners ADD COLUMN IF NOT EXISTS english_rate NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (english_rate >= 0);
-- ฝั่งงานของบริษัท (26 พ.ย. 2569) — homecare หรือ physio อย่างใดอย่างหนึ่ง · บริษัทเดิม = homecare
ALTER TABLE partners ADD COLUMN IF NOT EXISTS service_kind TEXT NOT NULL DEFAULT 'homecare' CHECK (service_kind IN ('homecare', 'physio'));
ALTER TABLE employees ADD COLUMN IF NOT EXISTS partner_id INTEGER REFERENCES partners (partner_id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_employees_partner ON employees (partner_id) WHERE partner_id IS NOT NULL;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS partner_id INTEGER REFERENCES partners (partner_id) ON DELETE RESTRICT;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS partner_status TEXT CHECK (partner_status IN ('pending', 'accepted'));
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS partner_rate NUMERIC(12, 2);
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS partner_sent_at TIMESTAMPTZ;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS partner_sent_by TEXT;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS partner_rejected_at TIMESTAMPTZ;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS partner_rejected_by INTEGER;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS partner_reject_reason TEXT;
-- ส่วนที่เป็นค่าภาษาใน partner_rate (partner_rate รวมค่าภาษาแล้ว)
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS partner_english NUMERIC(12, 2);
CREATE INDEX IF NOT EXISTS idx_case_visits_partner ON case_visits (partner_id, visit_date) WHERE partner_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS partner_visit_events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  visit_id    INTEGER,
  case_id     TEXT,
  partner_id  INTEGER NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('sent', 'accepted', 'reassigned', 'rejected', 'pulled')),
  employee_id TEXT,
  reason      TEXT,
  actor_id    TEXT,
  actor_name  TEXT,
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_partner_visit_events_partner ON partner_visit_events (partner_id, at);
CREATE TABLE IF NOT EXISTS partner_payments (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  partner_id   INTEGER NOT NULL REFERENCES partners (partner_id) ON DELETE RESTRICT,
  period_month TEXT NOT NULL CHECK (period_month ~ '^[0-9]{4}-[0-9]{2}$'),
  visits       INTEGER NOT NULL CHECK (visits >= 0),
  amount       NUMERIC(12, 2) NOT NULL CHECK (amount >= 0),
  note         TEXT,
  paid_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_by      TEXT,
  paid_by_name TEXT,
  UNIQUE (partner_id, period_month)
);

-- วันนัดเดิม (ก่อนมีระบบกะ) ยังไม่มีเจ้าของกะ — เติมด้วยพนักงานที่รับเคสนั้นอยู่
-- แตะเฉพาะแถวที่ assigned_to ว่าง และเคสมีคนรับ ไม่งั้นวันนัดเก่าจะไม่โผล่ในตารางงานของใครเลย
-- ยกเว้นกะที่ส่งให้พาร์ทเนอร์ / พาร์ทเนอร์เพิ่งปฏิเสธ (ยังไม่มีคน = ตั้งใจ ไม่ใช่ข้อมูลเก่า)
UPDATE case_visits v SET assigned_to = c.assigned_to
  FROM cases c
  WHERE v.case_id = c.case_id AND v.assigned_to IS NULL AND c.assigned_to IS NOT NULL
    AND v.partner_id IS NULL AND v.partner_rejected_at IS NULL;

-- ---------- case_visits: การไปจริง (actual) ----------
-- checked_in_by = คนที่กดเช็คอินจริง (snapshot) — แยกจาก assigned_to เผื่อสลับคนแล้วคนอื่นไปแทน
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS checked_in_by TEXT
  REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE;
-- เวลาเป็น TIMESTAMPTZ (ไม่ใช่ TEXT เหมือน created_at) เพราะต้องเอาไปลบกันหาชั่วโมง + ถูกเรื่อง timezone
-- ตั้งจาก now() ของ server เท่านั้น ไม่เชื่อเวลาเครื่องพนักงาน (กันปลอมเวลา)
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_in_at         TIMESTAMPTZ;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_in_lat        DOUBLE PRECISION;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_in_lng        DOUBLE PRECISION;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_in_accuracy_m DOUBLE PRECISION;  -- accuracy ที่ GPS เครื่องรายงาน (เมตร)
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_in_distance_m INTEGER;  -- ระยะจากพิกัดเคส (snapshot; null ถ้าเคสไม่มีพิกัด)
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_out_at        TIMESTAMPTZ;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_out_lat       DOUBLE PRECISION;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_out_lng       DOUBLE PRECISION;
-- true = อยู่นอก geofence / พิกัดน่าสงสัย → เข้ารายการให้ admin ตรวจ (ไม่บล็อกการเช็คอิน)
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS location_flagged    BOOLEAN NOT NULL DEFAULT FALSE;
-- ธงขึ้นเพราะอะไร (ข้อความอ่านออก เช่น 'เข้า: GPS คลาด ±900 ม. · ออก: ห่าง 1.2 กม.') — ธงเดียวรวมทั้งตอนเข้าและออก
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS location_note        TEXT;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_out_accuracy_m DOUBLE PRECISION;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_out_distance_m INTEGER;
-- admin แก้เวลา/ปิดกะให้ (ลืมเช็คเอาท์/GPS พัง) — เก็บว่าใครแก้ ไว้ตรวจสอบย้อนหลัง
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS adjusted_by TEXT
  REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------- รูปเซลฟี่ตอนเช็คอิน (บังคับตั้งแต่ ส.ค. 2026) ----------
-- หลักฐานว่าคนไปจริง (กัน GPS ปลอม) — เก็บ BYTEA ใน DB เหมือนรูปพนักงาน/ใบรับรอง เบราว์เซอร์ย่อก่อนส่ง
--
-- คอลัมน์ยังเป็น NULL ได้ ทั้งที่กติกาบังคับให้ถ่ายแล้ว — บังคับที่ checkInSchema (my/schema.js) แทน
-- เพราะเช็คอินที่เกิดก่อนกติกานี้ไม่มีรูป ใส่ NOT NULL แล้ว migration ล้มทันที
-- และการไล่ลบ/เติมรูปย้อนหลังให้ผ่าน constraint คือการแก้ประวัติการทำงานจริงเพื่อให้ตรงกับกฎที่เพิ่งตั้ง
-- ซึ่งแย่กว่าการยอมรับว่ากะเก่าไม่มีรูป (ดูได้จาก has_photo ที่ส่งไปให้หน้า admin อยู่แล้ว)
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_in_photo_data BYTEA;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_in_photo_mime TEXT;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_in_photo_size INTEGER;

-- ============================================================================
-- ค่าจ้างพนักงานของเคส — ตัวตั้งของ "สรุปค่าตอบแทน" ที่พนักงานเห็น
--
-- คัดลอกจากแพ็คเกจ/เรทตอนเปิดเคส แบบเดียวกับ fee (ค่าบริการฝั่งลูกค้า)
-- ต้อง snapshot ไม่ใช่อ่านสด เพราะเป็นตัวเลขที่พนักงานเห็นเป็น "รายได้ของตัวเอง"
-- ถ้าอ่านสดจากตารางเรท วันหนึ่งที่ปรับราคา ยอดของเดือนที่ผ่านไปแล้วจะขยับตาม
-- ============================================================================
ALTER TABLE cases ADD COLUMN IF NOT EXISTS staff_pay DOUBLE PRECISION CHECK (staff_pay >= 0);

-- แพ็คเกจกายภาพบำบัดไม่เคยมีช่องค่าจ้าง — เคสสายนี้จึงคำนวณค่าตอบแทนไม่ได้เลย
-- เพิ่มให้เป็นคู่กับ special_price (ราคาที่ลูกค้าจ่าย) เหมือน pkg_rates ที่มี customer_price คู่กับ staff_pay
ALTER TABLE physio_packages ADD COLUMN IF NOT EXISTS staff_pay DOUBLE PRECISION CHECK (staff_pay >= 0);

-- ค่าภาษาอังกฤษของแพ็คเกจกายภาพ (บาท ต่อแพ็คเกจ) — ลูกค้าขอนักกายภาพที่สื่อสารภาษาอังกฤษได้ บวกเพิ่มจากราคาสุทธิ
-- ตั้งรายแพ็คเกจ ไม่ใช่ค่าคงที่แบบ Homecare (ENGLISH_SURCHARGE) เพราะแพ็คเกจกายภาพมีจำนวนครั้งต่างกันมาก
-- ว่าง = แพ็คเกจนี้ไม่มีตัวเลือกภาษาอังกฤษ · เคสเก็บธงไว้ที่ cases.pkg_english คอลัมน์เดียวกับ Homecare
ALTER TABLE physio_packages ADD COLUMN IF NOT EXISTS english_fee DOUBLE PRECISION CHECK (english_fee >= 0);

-- รหัสแพ็คเกจที่คนอ่านออกและแก้ได้จากหน้าเว็บ (20 พ.ย. 2569) — PT-006 · HC-M24N-G1-RN
-- เป็นป้ายชื่อ ไม่ใช่ตัวเชื่อม: เคสยังผูกด้วย id เดิม · ห้ามซ้ำ (ไม่สนตัวพิมพ์) ข้ามสองตารางเช็คที่ชั้นแอป
-- แอปสร้างเองแบบ lazy และเติมรหัสตั้งต้นให้แถวที่ยังว่าง (server/src/packages/codes.js) — ตรงนี้ให้ migrate ได้โครงเดียวกัน
ALTER TABLE pkg_rates ADD COLUMN IF NOT EXISTS code TEXT;
ALTER TABLE physio_packages ADD COLUMN IF NOT EXISTS code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_pkg_rates_code ON pkg_rates (upper(code)) WHERE code IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_physio_packages_code ON physio_packages (upper(code)) WHERE code IS NOT NULL;

-- เคสเดิมที่เปิดก่อนมีคอลัมน์นี้ — เติมจากเรท/แพ็คเกจที่เคสอ้างอิงอยู่ (เท่าที่ยังหาเจอ)
-- แตะเฉพาะแถวที่ยังว่าง เคสที่กรอกค่าจ้างเองไว้แล้วไม่ถูกทับ
-- รันซ้ำได้เรื่อยๆ: ตั้งค่าจ้างในตารางเรท/แพ็คเกจทีหลังแล้วรันอีกครั้ง เคสที่ยังว่างจะได้ค่าไปด้วย
-- ไม่แตะเคสที่ปิด/ยกเลิกไปแล้ว: schema นี้รันใหม่ทุกครั้งที่ migrate บน production — ตั้งเรททีหลัง
-- แล้วเติมค่าจ้างย้อนให้เคสที่จบไปนานแล้ว = ตัวเลข "รายได้" ของงานเก่าโผล่ขึ้นมาเองโดยไม่มีใครสั่ง
UPDATE cases c SET staff_pay = r.staff_pay * c.pkg_quantity
  FROM pkg_rates r
  WHERE c.staff_pay IS NULL
    AND c.status NOT IN ('closed', 'cancelled')
    AND r.format_id = c.pkg_format_id
    AND r.grade_id IS NOT DISTINCT FROM c.pkg_grade_id
    AND r.staff_tier = c.pkg_staff_tier
    AND r.staff_pay IS NOT NULL;

-- สายกายภาพบำบัดคิดค่าจ้างต่อแพ็คเกจ ไม่มีเรท/ระดับพนักงาน จึงต้องเติมแยกอีกชุด
UPDATE cases c SET staff_pay = pp.staff_pay * c.pkg_quantity
  FROM physio_packages pp
  WHERE c.staff_pay IS NULL
    AND c.status NOT IN ('closed', 'cancelled')
    AND pp.physio_package_id = c.physio_package_id
    AND pp.staff_pay IS NOT NULL;

-- ค้นเคสที่ปิดแล้วของพนักงานคนหนึ่ง (หน้าสรุปค่าตอบแทน) — ดึงด้วย (assigned_to, status)
CREATE INDEX IF NOT EXISTS idx_cases_assignee_status ON cases (assigned_to, status);

-- ---------- index ----------
-- ตารางงานพนักงาน: "กะของฉันในวันที่..." ดึงด้วย (assigned_to, visit_date)
CREATE INDEX IF NOT EXISTS idx_case_visits_assignee ON case_visits (assigned_to, visit_date);
-- ปลด unique เดิม (case_id, visit_date) — วันเดียวมีได้หลายกะ/หลายคน (addVisit เลิกใช้ ON CONFLICT แล้ว)
-- index ค้นตามวัน (idx_case_visits_date) ยังอยู่ ปฏิทินจึงยังเร็วเหมือนเดิม
DROP INDEX IF EXISTS idx_case_visits_unique;

-- ============================================================================
-- ค่าตอบแทนย้ายมาคิดที่ "กะที่ทำจริง" แทน "เคสที่ปิด"
--
-- ของเดิมรวมยอดจาก cases.staff_pay ของเคสที่ปิดในเดือนนั้น โดยจ่ายให้ cases.assigned_to
-- ซึ่งผิดสองทาง: (1) เปลี่ยนผู้รับผิดชอบกลางคัน คนเดิมที่ไปทำจริงได้ศูนย์ ยอดทั้งก้อนตกกับคนที่ถืออยู่ตอนปิด
-- (2) เคสที่ลากข้ามเดือน เงินไปกองในเดือนที่ปิด ไม่ใช่เดือนที่ลงแรง
--
-- ของใหม่: ยอดของกะ = staff_pay ของกะเอง ถ้าไม่ได้ตั้งไว้ก็เกลี่ยจากยอดเคสหารจำนวนกะที่นัดไว้
-- (ไม่รวมกะที่ยกเลิก) แล้วนับให้ "คนที่เช็คอินจริง" ใน "เดือนที่เช็คอิน"
-- เคส 1 ใบ = แพ็คเกจ 1 ชุด ยอดรวมทุกกะจึงเท่ากับ cases.staff_pay เท่าเดิม แค่กระจายถูกคน/ถูกเดือน
-- ============================================================================
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS staff_pay DOUBLE PRECISION CHECK (staff_pay >= 0);

-- ดึงกะของคนที่เช็คอินตามเดือน (สรุปค่าตอบแทน) — ของเดิมมีแต่ index ตาม assigned_to
CREATE INDEX IF NOT EXISTS idx_case_visits_checkin ON case_visits (checked_in_by, check_in_at);

-- หน้าการมาทำงาน (ทุกคน) กรองตามช่วงเวลาเช็คอินของเดือน + เรียงใหม่ไปเก่า — ไม่มีดัชนีที่ขึ้นต้นด้วย check_in_at
-- เดิมจึงสแกนกะทั้งตาราง (ปรับความเร็ว 13 พ.ย. 2569 · ดู attendanceList ใน cases/repo.js)
CREATE INDEX IF NOT EXISTS idx_case_visits_checkin_at ON case_visits (check_in_at DESC) WHERE check_in_at IS NOT NULL;

-- ============================================================================
-- ประวัติการทำรายการของเคส (audit log)
--
-- คอลัมน์เวลาบนตาราง cases (assigned_at/closed_at/...) เก็บได้แค่ "ครั้งล่าสุด" และไม่บอกว่าใครกด
-- สลับพนักงาน 3 รอบแล้วปิดเคส เหลือร่องรอยแค่รอบสุดท้าย — ธุรกิจดูแลผู้รับบริการมีข้อพิพาทได้
-- (ญาติแจ้งว่าไม่มีคนมา / ใครสั่งเปลี่ยนคนดูแล / ใครยกเลิกเคส) จึงต้องมีบันทึกทีละครั้ง
--
-- actor_name เก็บชื่อ ณ ตอนนั้นคู่กับรหัส แบบเดียวกับ issued_by_name ของใบแจ้งหนี้:
-- คนทำรายการอาจเปลี่ยนชื่อหรือถูกลบทีหลัง ประวัติต้องยังอ่านได้ว่าตอนนั้นใครทำ
-- ============================================================================
CREATE TABLE IF NOT EXISTS case_events (
  event_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id    TEXT NOT NULL REFERENCES cases (case_id) ON DELETE CASCADE ON UPDATE CASCADE,

  -- created · edited · assigned · unassigned · started · closed · cancelled · reopened
  event      TEXT NOT NULL,
  detail     TEXT,   -- ข้อความอ่านออก เช่น 'มอบหมายให้ สมชาย ใจดี (EMP-0003)'

  actor_id   TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  actor_name TEXT,

  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_case_events_case ON case_events (case_id, event_id);

-- ============================================================================
-- เช็คอินให้ตรงกับ "แผน" ไม่ใช่แค่ตรงกับ "สถานที่"
--
-- ของเดิมเช็คแค่ว่าเป็นกะของตัวเองและยังไม่เคยเช็คอิน — กะของอาทิตย์หน้าจึงกดได้ตั้งแต่วันนี้
-- และไม่มีอะไรบอกว่ามาช้ากว่าเวลานัดแค่ไหน ทั้งที่ planned_start ถูกกรอกไว้อยู่แล้ว
--
-- ของใหม่: กะในอนาคตกดไม่ได้เลย (กันที่ route) · กะของวันที่ผ่านมาแล้วยังกดได้แต่ติดธง off_schedule
-- (พนักงานลืมกดตอนอยู่หน้างานเป็นเรื่องที่เกิดจริง ปิดทางเลยจะได้ข้อมูลที่ขาดไปเฉยๆ)
-- ============================================================================
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS check_in_late_minutes INTEGER;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS off_schedule BOOLEAN NOT NULL DEFAULT FALSE;

-- ============================================================================
-- รายการย่อยบนใบแจ้งหนี้ (ไม่บังคับต้องมี)
--
-- ใบส่วนใหญ่เป็น "แพ็คเกจ 1 ชุด = 1 บรรทัด" ซึ่งไม่ต้องใช้ตารางนี้เลย (items ว่าง = พิมพ์บรรทัดเดียวเหมือนเดิม)
-- แต่เคสที่ตกลงกันเป็นรายครั้ง ลูกค้าอยากเห็นว่าไปวันไหนบ้าง กี่ครั้ง ครั้งละเท่าไหร่
-- ของเดิมต้องพิมพ์ลงช่อง service_description เอาเองทุกใบ
--
-- เป็นสำเนา ณ วันออกใบเหมือนช่อง bill_to_* — ไม่ผูกกับ case_visits ด้วย FK
-- ลบกะทิ้งทีหลังแล้วใบที่ส่งลูกค้าไปแล้วต้องไม่เปลี่ยนตาม
-- ============================================================================
CREATE TABLE IF NOT EXISTS invoice_items (
  item_id     INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_id  TEXT NOT NULL REFERENCES invoices (invoice_id) ON DELETE CASCADE ON UPDATE CASCADE,
  seq         INTEGER NOT NULL,           -- ลำดับบนใบ (1, 2, 3, …)
  description TEXT NOT NULL,
  quantity    DOUBLE PRECISION NOT NULL DEFAULT 1 CHECK (quantity >= 0),
  unit_price  DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  amount      DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (amount >= 0),
  created_at  TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items (invoice_id, seq);

-- ============================================================================
-- อนุมัติค่าจ้างรายกะ — เช็คเอาท์แล้วยังไม่เป็นเงิน จนกว่าผู้จัดการจะกดอนุมัติ
--
-- ของเดิม "เช็คเอาท์ = ได้เงิน" ทันที ซึ่งไม่มีจังหวะให้ใครทักท้วงเลย
-- ทั้งที่มีกะที่ต้องดูก่อนจ่ายจริง: เช็คอินนอกพื้นที่ · มาสายหลายชั่วโมง ·
-- กดเข้า-ออกห่างกันไม่กี่วินาที (เจอมาแล้ว: เข้า 17:13 ออก 17:13 = 0 นาที แต่ได้ค่าจ้างเต็มกะ)
--
-- pending  = ทำงานจบแล้ว รอผู้จัดการตรวจ (ค่าปริยายของทุกกะ)
-- approved = ยืนยันแล้ว นับเข้าสรุปค่าตอบแทนของพนักงาน
-- rejected = ไม่จ่ายกะนี้ (เก็บเหตุผลไว้ ไม่ลบทิ้ง — พนักงานต้องเห็นได้ว่าทำไมถึงไม่ได้)
--
-- เก็บชื่อผู้อนุมัติ ณ ตอนนั้นคู่กับรหัส แบบเดียวกับใบแจ้งหนี้ — คนอนุมัติอาจลาออกทีหลัง
-- ============================================================================
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS pay_status TEXT NOT NULL DEFAULT 'pending'
  CHECK (pay_status IN ('pending', 'approved', 'rejected'));
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS approved_at      TEXT;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS approved_by      TEXT
  REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS approved_by_name TEXT;
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS pay_note         TEXT;  -- เหตุผลตอนไม่อนุมัติ

-- คิวรออนุมัติถูกเปิดดูบ่อย (ทุกวัน) และโตขึ้นเรื่อยๆ ตามจำนวนกะ — index เฉพาะแถวที่ยังค้าง
CREATE INDEX IF NOT EXISTS idx_case_visits_pending
  ON case_visits (checked_in_by, visit_date) WHERE pay_status = 'pending';

-- กะที่ "ระบบ" ยกเลิกให้ตอนปิด/ยกเลิกเคส (เวลาไทย 'YYYY-MM-DD HH24:MI:SS') — NULL = ไม่ได้ถูกยกเลิกแบบนั้น
-- ต้องแยกจากกะที่คนกดยกเลิกเอง: ตอนเปิดเคสใหม่ ระบบคืนเฉพาะกะที่ตัวเองยกเลิกไป
-- ถ้าไม่มีธงนี้ จะต้องเลือกระหว่างคืนทุกกะ (รวมที่ลูกค้าขอยกเลิกจริง) กับไม่คืนเลย (ต้องลงตารางใหม่ทั้งหมด)
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS auto_cancelled_at TEXT;

-- ============================================================================
-- เวลาที่บันทึกเปลี่ยนจาก UTC เป็นเวลาไทย
--
-- created_at/updated_at ทั้งระบบเคยเก็บเป็น UTC ขณะที่ระบบเช็คอิน/สรุปค่าตอบแทน
-- ใช้ Asia/Bangkok มาตั้งแต่ต้น สองเส้นแบ่งวันจึงเหลื่อมกันอยู่ 7 ชั่วโมง
-- ผลคือทุกอย่างที่เกิดระหว่างเที่ยงคืนถึงตีเจ็ดตามเวลาไทย ถูกลงวันที่/เดือนเป็นของก่อนหน้า
--   · เปิดเคสตีสองของวันที่ 1 ส.ค. -> created_at เป็น 31 ก.ค. -> หายจากรายงานเดือน ส.ค.
--     (ตัวกรองช่วงเวลาเทียบ prefix ของ created_at ตรงๆ ดู periodFilter ใน cases/repo.js)
--   · ออกใบแจ้งหนี้/รับชำระตอนกลางดึก -> ลงวันที่เป็นเมื่อวาน
--
-- CREATE TABLE ด้านบนถูกแก้ไปแล้ว แต่มีผลเฉพาะฐานข้อมูลที่สร้างใหม่
-- ฐานเดิมยังถือ DEFAULT เก่าอยู่ จึงต้อง SET DEFAULT ทับตรงนี้ (รันซ้ำได้ ไม่มีผลข้างเคียง)
--
-- แถวเดิมไม่ถูกแก้ย้อนหลังโดยตั้งใจ — เป็นการเขียนทับประวัติที่ตรวจสอบไม่ได้ว่าถูกจริงไหม
-- ข้อมูลก่อนวันรันคำสั่งนี้จึงยังเป็น UTC อยู่ (เหลื่อมได้ 1 วันเฉพาะรายการที่ทำตอนกลางดึก)
-- ============================================================================
DO $$
DECLARE
  t text;
  c text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'employees', 'employee_certificates', 'employee_portfolio',
    'customers', 'patients', 'cases', 'case_visits', 'case_events',
    'invoices', 'invoice_items',
    'pkg_grades', 'pkg_service_formats', 'pkg_rates', 'physio_packages'
  ] LOOP
    FOREACH c IN ARRAY ARRAY['created_at', 'updated_at'] LOOP
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = t AND column_name = c AND data_type = 'text'
      ) THEN
        EXECUTE format(
          'ALTER TABLE %I ALTER COLUMN %I SET DEFAULT to_char(now() AT TIME ZONE ''Asia/Bangkok'', ''YYYY-MM-DD HH24:MI:SS'')',
          t, c
        );
      END IF;
    END LOOP;
  END LOOP;
END $$;

-- ============================================================================
-- รายงานอาการผู้รับบริการ (case_reports)
--
-- ของเดิมเคสมีช่องอาการอยู่ช่องเดียว (cases.current_symptoms) ซึ่งเป็น "อาการ ณ วันเปิดเคส"
-- แก้ทับได้อย่างเดียว ย้อนดูไม่ได้ว่าเมื่อวานความดันเท่าไหร่ อาทิตย์ก่อนกินได้ไหม
-- ทั้งที่งานดูแลผู้รับบริการตัดสินใจจากแนวโน้ม ไม่ใช่จากค่าล่าสุดค่าเดียว
--
-- ตารางนี้คือ "บันทึกทีละครั้ง" ของเคสหนึ่งใบ กรอกกี่ครั้งก็ได้ ไม่ผูกกับกะ (case_visits)
-- เพราะเคสกายภาพ/เคสที่ไม่ได้ลงกะรายวันก็ต้องบันทึกอาการได้เหมือนกัน
--
-- สัญญาณชีพแยกเป็นคอลัมน์ละค่า ไม่ยัดรวมเป็นข้อความ — ต้องเรียงย้อนหลัง/ทำกราฟ/หาค่าผิดปกติได้
-- ทุกช่องเว้นว่างได้ (วัดไม่ครบทุกครั้งเป็นเรื่องปกติหน้างาน) แต่ต้องมีอย่างน้อยหนึ่งช่อง (ตรวจที่ zod)
--
-- reported_by_name เก็บชื่อ ณ ตอนนั้นคู่กับรหัส แบบเดียวกับ case_events/invoices —
-- คนบันทึกอาจเปลี่ยนชื่อหรือลาออกทีหลัง แต่บันทึกทางการแพทย์ต้องยังอ่านออกว่าตอนนั้นใครเขียน
-- ============================================================================
CREATE TABLE IF NOT EXISTS case_reports (
  report_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id     TEXT NOT NULL REFERENCES cases (case_id) ON DELETE CASCADE ON UPDATE CASCADE,

  -- วันที่ของอาการที่บันทึก (ไม่ใช่วันที่กดบันทึก — กรอกย้อนหลังได้) · เวลาที่วัด 'HH:MM' เว้นได้
  report_date TEXT NOT NULL,
  report_time TEXT,

  -- ---------- สัญญาณชีพ ----------
  -- ช่วงที่รับได้กว้างกว่าค่าปกติของคน เพราะหน้าที่ของ CHECK คือกันพิมพ์ผิดคนละหลัก (ชีพจร 780)
  -- ไม่ใช่ตัดสินว่าค่าไหนผิดปกติ — ค่าที่วิกฤตแต่จริงต้องบันทึกได้เสมอ
  bp_systolic      INTEGER          CHECK (bp_systolic  BETWEEN 40 AND 300),  -- ความดันตัวบน (mmHg)
  bp_diastolic     INTEGER          CHECK (bp_diastolic BETWEEN 20 AND 200),  -- ความดันตัวล่าง (mmHg)
  pulse            INTEGER          CHECK (pulse BETWEEN 20 AND 250),         -- ชีพจร (ครั้ง/นาที)
  respiratory_rate INTEGER          CHECK (respiratory_rate BETWEEN 4 AND 80),-- หายใจ (ครั้ง/นาที)
  spo2             INTEGER          CHECK (spo2 BETWEEN 50 AND 100),          -- ออกซิเจนปลายนิ้ว (%)
  temperature_c    DOUBLE PRECISION CHECK (temperature_c BETWEEN 30 AND 45),  -- อุณหภูมิ (°C)
  blood_sugar      DOUBLE PRECISION CHECK (blood_sugar BETWEEN 10 AND 800),   -- น้ำตาลปลายนิ้ว (mg/dL)
  pain_score       INTEGER          CHECK (pain_score BETWEEN 0 AND 10),      -- ระดับความเจ็บปวด 0–10

  -- ---------- อาการ / การดูแล ----------
  symptoms      TEXT,  -- อาการที่พบวันนี้
  care_given    TEXT,  -- การดูแลที่ให้
  intake_output TEXT,  -- อาหาร / ขับถ่าย / การนอน
  follow_up     TEXT,  -- สิ่งที่ต้องติดตามต่อ
  note          TEXT,

  reported_by      TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  reported_by_name TEXT,

  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

-- อ่านเป็นชุดของเคสเดียวเสมอ เรียงล่าสุดขึ้นก่อน (report_id ตัดสินเมื่อวันเดียวกันมีหลายรอบ)
CREATE INDEX IF NOT EXISTS idx_case_reports_case ON case_reports (case_id, report_date DESC, report_id DESC);

-- ---------- ผูกรายงานเข้ากับ "กะ/นัด" ที่ไปทำจริง ----------
-- ของเดิมรายงานผูกกับเคสอย่างเดียว จึงตอบไม่ได้ว่าคอร์สกายภาพ 10 ครั้ง บันทึกอาการครบทุกครั้งหรือยัง
-- (นับจำนวนแถวไม่ได้ เพราะวันเดียวบันทึกซ้ำได้ และรายงานที่ไม่ได้เกิดจากการไปเยี่ยมก็มี)
--
-- เว้นว่างได้ = รายงานของเคสที่ไม่ได้ผูกกับกะไหน เช่น พยาบาลโทรติดตามอาการทางโทรศัพท์
-- ON DELETE SET NULL ไม่ใช่ CASCADE — ลบกะทิ้งแล้วบันทึกอาการต้องไม่หายตาม
-- (เป็นบันทึกทางการแพทย์ ไม่ใช่ข้อมูลประกอบของกะ) แค่กลายเป็นรายงานที่ไม่ผูกกับนัดไหน
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS visit_id INTEGER
  REFERENCES case_visits (visit_id) ON DELETE SET NULL;

-- "กะนี้บันทึกรายงานหรือยัง" ถูกถามทุกครั้งที่เปิดหน้างานวันนี้ของพนักงาน
CREATE INDEX IF NOT EXISTS idx_case_reports_visit ON case_reports (visit_id);

-- ============================================================================
-- แบบบันทึกการดูแลประจำวัน (Caregiver Daily Care Record)
--
-- ของเดิมเป็นฟอร์มสั้น (สัญญาณชีพ + อาการ 5 ช่องข้อความ) ใช้ได้กับทุกเคส
-- แต่ไม่พอสำหรับเคสดูแลระยะยาว: NG feeding, ดูดเสมหะ, ปริมาณขับถ่าย, การเปลี่ยนท่า
-- ล้วนเป็นตัวเลข/สถานะที่ต้องเทียบข้ามเวรได้ ไม่ใช่ข้อความอิสระที่คนอ่านต้องมาตีความเอง
--
-- ใช้ตารางเดิม (case_reports) ไม่แยกตารางใหม่ เพราะเป็น "บันทึกอาการหนึ่งครั้ง" เหมือนกัน
-- ต่างกันแค่เคสประเภทไหนกรอกกี่ช่อง — ทุกคอลัมน์ว่างได้ ฟอร์มสั้นจึงยังบันทึกได้เหมือนเดิม
-- (หน้าเว็บเลือกฟอร์มจากประเภทเคส: ดูแลผู้สูงอายุ/ติดเตียง/หลังผ่าตัด ที่เป็นสาย Homecare)
--
-- ค่าที่เป็นตัวเลือกตายตัวเก็บเป็นรหัสอังกฤษ + CHECK ให้ฐานข้อมูลกันค่าแปลกปลอม
-- คำไทยที่แสดงอยู่ฝั่งหน้าเว็บที่เดียว (labels.js) แบบเดียวกับสถานะเคส/ตำแหน่งพนักงาน
-- ============================================================================

-- ---------- 1. ข้อมูลการปฏิบัติงาน ----------
-- เวร: day = 07:00-19:00, night = 19:00-07:00, other = นอกเหนือจากนี้ (ระบุในหมายเหตุ)
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS shift TEXT CHECK (shift IN ('day', 'night', 'other'));
-- routine = รอบปกติ, change = อาการเปลี่ยนจากเดิม, incident = เหตุการณ์ผิดปกติที่ต้องรายงานทันที
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS report_type TEXT NOT NULL DEFAULT 'routine'
  CHECK (report_type IN ('routine', 'change', 'incident'));

-- ---------- 2. สภาพทั่วไป ----------
-- คำถามแรกของฟอร์ม: เทียบกับรายงานครั้งก่อนแล้วเป็นอย่างไร
-- การจับ "การเปลี่ยนแปลงจากเดิม" มีค่ากว่าตัวเลขดิบ เพราะค่าปกติของผู้รับบริการแต่ละคนไม่เท่ากัน
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS condition_change TEXT
  CHECK (condition_change IN ('same', 'better', 'worse', 'new_issue'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS consciousness TEXT
  CHECK (consciousness IN ('alert', 'drowsy', 'confused', 'restless', 'unresponsive', 'other'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS mood TEXT
  CHECK (mood IN ('normal', 'anxious', 'aggressive', 'uncooperative', 'other'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS breathing TEXT
  CHECK (breathing IN ('normal', 'dyspnea', 'cough', 'sputum_up', 'other'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS sleep TEXT
  CHECK (sleep IN ('good', 'interrupted', 'insomnia', 'hypersomnia'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS pain_location TEXT;

-- ---------- 3. สัญญาณชีพ (ที่เหลืออยู่ในตารางแล้ว) ----------
-- น้ำหนัก: ติดตามเฉพาะบางเคส (บวมน้ำ/ภาวะโภชนาการ) จึงไม่บังคับ
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS weight_kg DOUBLE PRECISION
  CHECK (weight_kg > 0 AND weight_kg <= 500);

-- ---------- 4. ระบบหายใจ / Tracheostomy / Oxygen ----------
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS oxygen_use TEXT CHECK (oxygen_use IN ('none', 'in_use'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS oxygen_lpm DOUBLE PRECISION
  CHECK (oxygen_lpm >= 0 AND oxygen_lpm <= 60);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS sputum_amount TEXT
  CHECK (sputum_amount IN ('none', 'small', 'moderate', 'large'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS sputum_color TEXT
  CHECK (sputum_color IN ('clear', 'white', 'yellow', 'green', 'blood', 'other'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS sputum_character TEXT
  CHECK (sputum_character IN ('thin', 'thick', 'sticky'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS suction_status TEXT
  CHECK (suction_status IN ('done', 'not_needed', 'problem'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS suction_count INTEGER
  CHECK (suction_count >= 0 AND suction_count <= 99);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS trach_status TEXT CHECK (trach_status IN ('normal', 'problem'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS inner_tube_care TEXT
  CHECK (inner_tube_care IN ('done', 'not_done', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS cuff_care TEXT CHECK (cuff_care IN ('done', 'problem', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS neck_wound TEXT
  CHECK (neck_wound IN ('normal', 'red', 'swollen', 'discharge', 'other'));

-- ---------- 5. อาหารและน้ำ ----------
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS feed_route TEXT CHECK (feed_route IN ('oral', 'ng', 'peg'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS feed_formula TEXT;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS feed_volume_ml DOUBLE PRECISION
  CHECK (feed_volume_ml >= 0 AND feed_volume_ml <= 5000);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS feed_rate_ml_hr DOUBLE PRECISION
  CHECK (feed_rate_ml_hr >= 0 AND feed_rate_ml_hr <= 1000);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS water_flush_ml DOUBLE PRECISION
  CHECK (water_flush_ml >= 0 AND water_flush_ml <= 5000);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS feed_tolerance TEXT
  CHECK (feed_tolerance IN ('normal', 'fullness', 'nausea', 'vomiting', 'bloating', 'other'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS gastric_output_ml DOUBLE PRECISION
  CHECK (gastric_output_ml >= 0 AND gastric_output_ml <= 5000);

-- ---------- 6. การขับถ่าย ----------
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS urine_ml DOUBLE PRECISION
  CHECK (urine_ml >= 0 AND urine_ml <= 10000);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS urine_color TEXT
  CHECK (urine_color IN ('normal', 'dark', 'cloudy', 'blood', 'other'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS urine_odor BOOLEAN;   -- true = กลิ่นผิดปกติ
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS foley_status TEXT CHECK (foley_status IN ('normal', 'problem', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS stool_count INTEGER CHECK (stool_count >= 0 AND stool_count <= 30);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS stool_amount TEXT CHECK (stool_amount IN ('small', 'moderate', 'large'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS stool_grams DOUBLE PRECISION
  CHECK (stool_grams >= 0 AND stool_grams <= 5000);
-- Bristol Stool Scale 1-7 (มาตรฐานสากล ใช้เลขเดียวแทนการบรรยายลักษณะ)
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS stool_scale INTEGER CHECK (stool_scale BETWEEN 1 AND 7);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS diaper_changes INTEGER
  CHECK (diaper_changes >= 0 AND diaper_changes <= 30);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS gas_vent_ml DOUBLE PRECISION
  CHECK (gas_vent_ml >= 0 AND gas_vent_ml <= 5000);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS other_output_ml DOUBLE PRECISION
  CHECK (other_output_ml >= 0 AND other_output_ml <= 5000);

-- ---------- 7. ADL / การดูแลตัวบุคคล ----------
-- BOOLEAN ที่ว่างได้: NULL = ไม่ได้ระบุ/ไม่เกี่ยวกับเคสนี้, true = ทำแล้ว, false = ไม่ได้ทำ
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS adl_bath        BOOLEAN;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS adl_oral_care   BOOLEAN;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS adl_hair_wash   BOOLEAN;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS adl_skin_care   BOOLEAN;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS adl_clothes     BOOLEAN;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS adl_eye_care    BOOLEAN;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS adl_transfer    BOOLEAN;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS adl_ambulation  BOOLEAN;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS positioning_count INTEGER
  CHECK (positioning_count >= 0 AND positioning_count <= 48);

-- ---------- 8. ฟื้นฟู / กิจกรรม ----------
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS rehab_rom TEXT CHECK (rehab_rom IN ('done', 'not_done', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS rehab_program TEXT CHECK (rehab_program IN ('done', 'not_done', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS rehab_minutes INTEGER CHECK (rehab_minutes >= 0 AND rehab_minutes <= 600);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS rehab_cooperation TEXT CHECK (rehab_cooperation IN ('good', 'fair', 'poor'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS rehab_after TEXT
  CHECK (rehab_after IN ('normal', 'tired', 'pain', 'abnormal'));

-- ---------- 9. ผิวหนัง / แผล ----------
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS skin_status TEXT CHECK (skin_status IN ('normal', 'abnormal'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS skin_redness BOOLEAN;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS pressure_sore BOOLEAN;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS wound_progress TEXT CHECK (wound_progress IN ('better', 'same', 'worse', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS wound_location TEXT;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS dressing_done BOOLEAN;
-- รูปแผล: เก็บ BYTEA ในฐานข้อมูลแบบเดียวกับรูปเช็คอิน/ใบรับรอง (เบราว์เซอร์ย่อก่อนส่ง)
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS wound_photo_data BYTEA;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS wound_photo_mime TEXT;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS wound_photo_size INTEGER;

-- ---------- 10. สายและอุปกรณ์ทางการแพทย์ ----------
-- ok = อยู่ตำแหน่งปกติ/ทำงานปกติ, problem = ผิดปกติ (ต้องกรอกรายละเอียด), na = เคสนี้ไม่มีอุปกรณ์นี้
-- แยกเป็นคอลัมน์ละชิ้นแทน JSON เพื่อให้ค้น/นับได้ตรงๆ ว่าเดือนนี้มีปัญหาสาย NG กี่ครั้ง
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS dev_ng        TEXT CHECK (dev_ng        IN ('ok', 'problem', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS dev_peg       TEXT CHECK (dev_peg       IN ('ok', 'problem', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS dev_trach     TEXT CHECK (dev_trach     IN ('ok', 'problem', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS dev_foley     TEXT CHECK (dev_foley     IN ('ok', 'problem', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS dev_oxygen    TEXT CHECK (dev_oxygen    IN ('ok', 'problem', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS dev_feed_pump TEXT CHECK (dev_feed_pump IN ('ok', 'problem', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS dev_suction   TEXT CHECK (dev_suction   IN ('ok', 'problem', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS dev_colostomy TEXT CHECK (dev_colostomy IN ('ok', 'problem', 'na'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS device_issue  TEXT;

-- ---------- 11. สิ่งผิดปกติ / เหตุการณ์ ----------
-- เก็บเป็น array เพราะเหตุการณ์เดียวเข้าได้หลายข้อ (ล้ม + เลือดออก พร้อมกัน)
-- ไม่ผูก CHECK กับรายการที่ใช้อยู่ เพราะรายการเหตุการณ์ต้องเพิ่มได้ตามที่หน้างานเจอจริง
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS incident_types TEXT[];
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS incident_detail TEXT;
-- แจ้งพยาบาลแล้วหรือยัง: เวลาที่แจ้ง 'HH:MM' และแจ้งใคร (บันทึกไว้ ไม่ใช่แค่ธง "แจ้งแล้ว")
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS rn_notified_at TEXT;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS rn_notified_to TEXT;

-- ค้นรายงานที่ไม่ใช่รอบปกติ (อาการเปลี่ยน/เหตุการณ์) — สิ่งแรกที่ผู้จัดการจะถามหา
CREATE INDEX IF NOT EXISTS idx_case_reports_incident
  ON case_reports (report_date DESC) WHERE report_type <> 'routine';

-- ============================================================================
-- แบบบันทึกการรักษาทางกายภาพบำบัด (Physiotherapy Session Record)
--
-- เคสกายภาพไม่ได้ "ดูแลต่อเนื่องทั้งเวร" แต่เป็นการรักษาเป็นครั้ง ครั้งละ 45–60 นาที
-- ฟอร์มดูแลประจำวันจึงใช้ไม่ได้: ไม่มี NG/ขับถ่าย/เปลี่ยนผ้าอ้อมให้กรอก
-- ส่วนสิ่งที่ต้องบันทึกจริง (ทำท่าอะไร ผู้รับบริการทำได้แค่ไหน ปวดเปลี่ยนไปไหม ทนได้หรือไม่)
-- กลับไม่มีช่องอยู่เลย ที่ผ่านมาจึงถูกยัดลงช่องข้อความอิสระ ซึ่งเทียบข้ามครั้งไม่ได้
--
-- ใช้ตาราง case_reports เดิมเหมือนกัน (เป็น "บันทึกหนึ่งครั้ง" แบบเดียวกัน ต่างแค่ชุดช่องที่กรอก)
-- และใช้คอลัมน์เดิมซ้ำให้มากที่สุด — ปวด/สัญญาณชีพ/ระยะเวลา/ความร่วมมือ/เหตุการณ์ผิดปกติ
-- มีอยู่แล้วทั้งหมด เพิ่มเฉพาะสิ่งที่ฟอร์มเดิมไม่มีที่เก็บจริงๆ
--
-- ค่าหลังการรักษาแยกเป็นคอลัมน์ของตัวเอง (post_*) ไม่ใช่บันทึกเป็นรายงานอีกใบ
-- เพราะ "ก่อน→หลัง ของครั้งเดียวกัน" คือตัวเลขที่ใช้ตัดสินว่าโปรแกรมหนักไปหรือได้ผล
-- ถ้าแยกใบจะเทียบคู่กันไม่ได้เลยเวลาไล่ย้อนหลัง (และไม่รู้ว่าใบไหนคู่กับใบไหน)
-- ============================================================================

-- การรักษาที่ให้ในครั้งนี้ — array เพราะครั้งหนึ่งทำหลายอย่างเป็นปกติ (ยืด + ฝึกเดิน + ประคบร้อน)
-- ไม่ผูก CHECK แบบเดียวกับ incident_types: รายการหัตถการต้องเพิ่มได้ตามที่หน้างานใช้จริง
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS physio_treatments TEXT[];

-- ระดับการช่วยเหลือ = ตัวชี้วัดผลลัพธ์หลักของงานฟื้นฟู (ตัวเลขที่ควรดีขึ้นเมื่อคอร์สเดินไป)
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS assist_level TEXT
  CHECK (assist_level IN ('independent', 'supervision', 'min_assist', 'mod_assist', 'max_assist', 'dependent'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS walk_aid TEXT
  CHECK (walk_aid IN ('none', 'cane', 'walker', 'wheelchair', 'unable'));
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS walk_distance_m DOUBLE PRECISION
  CHECK (walk_distance_m >= 0 AND walk_distance_m <= 5000);

-- ---------- หลังการรักษา ----------
-- ปวดก่อน (pain_score) เทียบปวดหลัง = ผลของครั้งนี้ · สัญญาณชีพหลังออกกำลัง = ความปลอดภัย
-- ช่วงค่าตรงกับคอลัมน์ก่อนทำทุกตัว เพื่อให้เทียบกันได้ตรงๆ และกันพิมพ์ผิดคนละหลักเหมือนกัน
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS post_pain_score   INTEGER CHECK (post_pain_score BETWEEN 0 AND 10);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS post_bp_systolic  INTEGER CHECK (post_bp_systolic  BETWEEN 40 AND 300);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS post_bp_diastolic INTEGER CHECK (post_bp_diastolic BETWEEN 20 AND 200);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS post_pulse        INTEGER CHECK (post_pulse BETWEEN 20 AND 250);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS post_spo2         INTEGER CHECK (post_spo2 BETWEEN 50 AND 100);

-- โปรแกรมที่บ้าน — ผลของคอร์สกายภาพขึ้นกับสิ่งที่ทำต่อในวันที่นักกายภาพไม่ได้ไป
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS home_program TEXT
  CHECK (home_program IN ('done', 'not_done', 'na'));

-- ---------- แบบบันทึกการตรวจรักษา (นักกายภาพ · 2 พ.ย. 2569) ----------
-- ใช้แทนชุดช่องเดิมของฟอร์มกายภาพ คอลัมน์เดิมคงไว้ให้ใบเก่าเปิดอ่านได้ · น้ำหนัก/สัญญาณชีพใช้คอลัมน์เดิม
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS height_cm DOUBLE PRECISION CHECK (height_cm BETWEEN 30 AND 250);
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS chief_complaint TEXT;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS physical_exam   TEXT;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS diagnosis       TEXT;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS treatment_plan  TEXT;
-- SODIAP (11 พ.ย. 2569): S/O/D/P = chief_complaint/physical_exam/diagnosis/treatment_plan · เพิ่ม I และ A
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS intervention    TEXT;
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS assessment      TEXT;

-- รูปที่แนบกับรายงาน (หลายรูปต่อใบ) — รายงานถูกลบ รูปลบตาม
CREATE TABLE IF NOT EXISTS case_report_images (
  image_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_id  INTEGER NOT NULL REFERENCES case_reports (report_id) ON DELETE CASCADE,
  data       BYTEA NOT NULL,
  mime       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_case_report_images_report ON case_report_images (report_id);

-- ============================================================================
-- ทีมพนักงานของเคส (case_team) — เคสหนึ่งมีคนดูแลได้มากกว่าหนึ่งคน
--
-- ของเดิม cases.assigned_to เก็บได้คนเดียว ซึ่งไม่พอกับงานจริง:
-- เคสติดเตียงมีเวรเช้า/เวรดึกคนละคน และเคสที่มีทั้งผู้ช่วยพยาบาลกับนักกายภาพ
-- ทางแก้เดิมคือสลับ assigned_to ไปมา ทำให้เห็นได้แค่คนล่าสุดว่าใครถือเคสนี้อยู่
--
-- ไม่ทิ้ง cases.assigned_to เพราะทั้งระบบยึดมันเป็น "ผู้รับผิดชอบหลัก":
-- CHECK ของสถานะเคส (จับคู่แล้ว = ต้องมีคน), กะที่ไม่ระบุคนจะตกเป็นของคนนี้,
-- และการเปลี่ยนสถานะเคสทั้งหมด — ตารางนี้จึงเป็น "คนที่เหลือในทีม" ไม่ใช่ตัวแทน
--
-- ON DELETE CASCADE ทั้งสองทาง: ลบเคสแล้วทีมหายตาม · ลบพนักงานถาวรแล้วชื่อหายจากทีม
-- (ต่างจาก case_visits/case_reports ที่เป็นบันทึกการทำงานจริงและต้องเก็บไว้เป็นประวัติ
--  ตารางนี้บอกแค่ "ตอนนี้ใครดูแลอยู่" ไม่ใช่หลักฐานว่าใครทำอะไรไปแล้ว)
-- ============================================================================
CREATE TABLE IF NOT EXISTS case_team (
  case_id     TEXT NOT NULL REFERENCES cases (case_id) ON DELETE CASCADE ON UPDATE CASCADE,
  employee_id TEXT NOT NULL REFERENCES employees (employee_id) ON DELETE CASCADE ON UPDATE CASCADE,

  -- ใครเพิ่มเข้ามาเมื่อไหร่ — ประวัติเต็มอยู่ใน case_events แล้ว ที่นี่เก็บไว้โชว์บนการ์ดของคนนั้น
  added_at    TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  added_by    TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,

  -- คนเดิมเพิ่มซ้ำไม่ได้ (กดปุ่มซ้ำ/สองคนกดพร้อมกันก็ได้แถวเดียว)
  PRIMARY KEY (case_id, employee_id)
);

-- "เคสที่ฉันอยู่ในทีม" ถูกถามทุกครั้งที่พนักงานเปิดแอป
CREATE INDEX IF NOT EXISTS idx_case_team_employee ON case_team (employee_id);

-- ============================================================================
-- เงินมัดจำ + การรับชำระหลายงวด
--
-- ของเดิมใบแจ้งหนี้จ่ายได้ครั้งเดียวจบ (กดชำระ = สถานะเป็น paid ทั้งใบ)
-- แต่งานดูแลผู้รับบริการเก็บมัดจำก่อนเริ่มงานเป็นเรื่องปกติ แล้วเก็บส่วนที่เหลือทีหลัง
-- ที่ผ่านมาจึงต้องออกใบสองใบแยกกัน ซึ่งทำให้ยอดรวมของเคสอ่านไม่ออกว่าตกลงกันเท่าไหร่
--
-- เงินที่รับจริงแต่ละครั้งอยู่ในตาราง invoice_payments — ไม่เก็บยอดสะสมซ้ำไว้บนใบ
-- เพราะยอดสองที่มีวันหนึ่งจะไม่ตรงกัน (ลบรายการรับเงินแล้วลืมหักยอดสะสม)
-- ============================================================================

-- ---------- การรับชำระแต่ละครั้ง ----------
-- ลบใบทิ้ง (ใบร่าง) แล้วรายการรับเงินหายตาม — ใบที่มีการรับเงินแล้วลบไม่ได้อยู่แล้ว (ต้อง "ยกเลิก" แทน)
-- received_by_name เก็บชื่อ ณ ตอนนั้นคู่กับรหัส แบบเดียวกับผู้ออกใบ — คนรับเงินอาจลาออกทีหลัง
CREATE TABLE IF NOT EXISTS invoice_payments (
  payment_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_id   TEXT NOT NULL REFERENCES invoices (invoice_id) ON DELETE CASCADE ON UPDATE CASCADE,

  amount       DOUBLE PRECISION NOT NULL CHECK (amount > 0),
  paid_at      TEXT NOT NULL,            -- 'YYYY-MM-DD' วันที่ได้รับเงินจริง
  -- true = งวดนี้คือเงินมัดจำ (งวดแรก) · ใช้แยกในใบเสร็จและรายงาน
  is_deposit   BOOLEAN NOT NULL DEFAULT FALSE,
  method       TEXT,
  note         TEXT,

  received_by      TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  received_by_name TEXT,

  created_at   TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

-- รหัส+payload ของคำขอรับเงินจาก client: retry หลัง response timeout ต้องชี้กลับ payment เดิม
-- NULL ยอมไว้เฉพาะข้อมูลเก่า/ข้อมูล migration ก่อนมีระบบ idempotency
ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS request_id UUID;
ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS request_payload JSONB;
-- ถ้ารับเงินจากสลิปที่ลูกค้าส่งมา ให้ย้อนตรวจได้ว่างวดนี้ยืนยันจากสลิปใบไหน
ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS slip_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_invoice_payments_invoice ON invoice_payments (invoice_id, payment_id);

-- ---------- สลิปโอนเงินของลูกค้า (หลักฐานการรับชำระ) ----------
-- ผูกกับใบ ไม่ใช่กับงวดรับเงิน — ลูกค้ามักส่งสลิปมาทีหลัง และใบหนึ่งรับเงินได้หลายงวดหลายสลิป
-- เก็บรูปในฐานข้อมูล (BYTEA) แบบเดียวกับรูปใบรับรอง/รูปเช็คอิน — ย่อในเบราว์เซอร์มาแล้วใบละราว 100-300 KB
CREATE TABLE IF NOT EXISTS invoice_slips (
  slip_id      INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_id   TEXT NOT NULL REFERENCES invoices (invoice_id) ON DELETE CASCADE ON UPDATE CASCADE,
  image_data   BYTEA NOT NULL,
  image_mime   TEXT NOT NULL,
  image_size   INTEGER NOT NULL,
  uploaded_by      TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  uploaded_by_name TEXT,
  created_at   TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);
-- ของเดิมที่ทีมแนบหลังรับเงินถือว่ายืนยันแล้ว · ของลูกค้า/LINE ใส่ pending ตอน INSERT
ALTER TABLE invoice_slips ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'confirmed';
ALTER TABLE invoice_slips ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'staff';
ALTER TABLE invoice_slips ADD COLUMN IF NOT EXISTS extracted_amount DOUBLE PRECISION;
ALTER TABLE invoice_slips ADD COLUMN IF NOT EXISTS extracted_date TEXT;
ALTER TABLE invoice_slips ADD COLUMN IF NOT EXISTS extracted_ref TEXT;
ALTER TABLE invoice_slips ADD COLUMN IF NOT EXISTS extracted_bank TEXT;
ALTER TABLE invoice_slips ADD COLUMN IF NOT EXISTS reviewed_at TEXT;
ALTER TABLE invoice_slips ADD COLUMN IF NOT EXISTS reviewed_by TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE invoice_slips ADD COLUMN IF NOT EXISTS reviewed_by_name TEXT;
ALTER TABLE invoice_slips ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
ALTER TABLE invoice_slips ADD COLUMN IF NOT EXISTS payment_id INTEGER;
ALTER TABLE invoice_slips ADD COLUMN IF NOT EXISTS source_ref TEXT;
CREATE INDEX IF NOT EXISTS idx_invoice_slips_invoice ON invoice_slips (invoice_id, slip_id);
CREATE INDEX IF NOT EXISTS idx_invoice_slips_pending ON invoice_slips (invoice_id, slip_id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoice_slips_source_ref ON invoice_slips (source_ref);

-- คิวแจ้งทีม HomeCare เมื่อมีสลิปจากลูกค้า · ระบบแชทดึงไปส่ง LINE ทีมแบบเดียวกับคิวส่งบิล
CREATE TABLE IF NOT EXISTS invoice_slip_outbox (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slip_id     INTEGER NOT NULL UNIQUE REFERENCES invoice_slips (slip_id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts    INTEGER NOT NULL DEFAULT 0,
  claimed_at  TIMESTAMPTZ,
  sent_at     TIMESTAMPTZ,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS idx_invoice_slip_outbox_pending
  ON invoice_slip_outbox (created_at) WHERE sent_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoice_payments_request_id
  ON invoice_payments (request_id);

-- ใบที่ชำระครบไปแล้วก่อนมีระบบงวด — ย้ายเข้าเป็นรายการรับเงินหนึ่งงวด ให้ยอดที่รับแล้วตรงกับความจริง
-- (ไม่งั้นใบเก่าทุกใบจะกลายเป็น "รับแล้ว 0 บาท" ทั้งที่ปิดยอดไปแล้ว)
-- แตะเฉพาะใบที่ยังไม่มีรายการรับเงินเลย จึงรันซ้ำได้ไม่เกิดยอดซ้ำ
INSERT INTO invoice_payments (invoice_id, amount, paid_at, method, received_by, received_by_name, created_at)
SELECT i.invoice_id, i.total, COALESCE(i.paid_at, i.issue_date), i.payment_method, i.paid_by, i.paid_by_name, i.updated_at
FROM invoices i
WHERE i.status = 'paid'
  AND i.total > 0
  AND NOT EXISTS (SELECT 1 FROM invoice_payments p WHERE p.invoice_id = i.invoice_id);

-- ============================================================================
-- แผนการวางบิล: เก็บเต็มจำนวน หรือแบ่งเป็น "ใบมัดจำ" + "ใบส่วนที่เหลือ"
--
-- เงินมัดจำไม่ใช่ตัวเลขบนใบเดียว แต่เป็นใบของตัวเอง เพราะสิ่งที่ส่งให้ลูกค้าคือ "บิลที่ต้องจ่ายตอนนี้"
-- ถ้าใช้ใบเดียวแล้วเขียนว่ารับมัดจำไปแล้วเท่าไหร่ ลูกค้าจะถือเอกสารที่ยอดหน้าใบไม่ใช่ยอดที่ต้องโอน
--
-- billing_kind: full = เก็บครั้งเดียวจบ · deposit = ใบมัดจำ (ใบแรก) · balance = ใบส่วนที่เหลือ
--               NULL = เพิ่งเปิดเคส ยังไม่ได้เลือกว่าจะเก็บแบบไหน — ใบยังไม่ถูกใช้เป็นเอกสาร
-- parent_invoice_id: ใบส่วนที่เหลือชี้กลับไปที่ใบมัดจำ ให้ไล่คู่กันได้ว่ามาจากแผนเดียวกัน
--
-- ห่อด้วย DO block เพราะการเติมค่าให้ใบเก่าต้องเกิดครั้งเดียวตอนเพิ่มคอลัมน์
-- (schema.sql ถูกรันซ้ำทุกครั้งที่ deploy — ถ้าเขียน UPDATE ... WHERE billing_kind IS NULL ลอยไว้
--  ใบที่เพิ่งเปิดเคสและยังไม่ได้เลือกวิธีเก็บเงิน จะโดนเหมาเป็น "เต็มจำนวน" ทุกครั้งที่ deploy)
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'invoices' AND column_name = 'billing_kind'
  ) THEN
    ALTER TABLE invoices ADD COLUMN billing_kind TEXT
      CHECK (billing_kind IN ('full', 'deposit', 'balance'));

    -- ใบทุกใบที่มีอยู่ก่อนหน้านี้คือใบเก็บเต็มจำนวน (ยังไม่เคยมีระบบแบ่งงวด)
    UPDATE invoices SET billing_kind = 'full';
  END IF;
END $$;

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS parent_invoice_id TEXT
  REFERENCES invoices (invoice_id) ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX IF NOT EXISTS idx_invoices_parent ON invoices (parent_invoice_id);


-- ============================================================================
-- รอบจ่ายค่าตอบแทนพนักงาน (payroll)
--
-- ระบบเดิมตอบได้แค่ "เดือนนี้ต้องจ่ายใครเท่าไหร่" (ดู attendanceReport) แต่ไม่มีอะไรบันทึกว่า
-- "จ่ายไปแล้วหรือยัง" เงินหนึ่งกะจึงมีแค่สองสถานะ: รอตรวจ กับ อนุมัติแล้ว
-- คนทำบัญชีต้องจำเอง/จดนอกระบบว่ารอบที่แล้วจ่ายถึงกะไหน ซึ่งพลาดแล้วคือจ่ายซ้ำหรือจ่ายขาด
--
-- ---------- "รอบ" คืออะไร ----------
-- รอบ = ตะกร้าของกะที่อนุมัติแล้วและ "ยังไม่เคยถูกจ่าย" โดยมีวันตัดรอบเป็นเพดาน — ไม่มีขอบล่าง
--
-- จงใจไม่ใช้ช่วงวันตายตัว (1-15 / 16-สิ้นเดือน) เพราะกะที่อนุมัติช้าจะตกหล่นถาวร:
-- กะวันที่ 12 ที่เพิ่งกดอนุมัติวันที่ 20 จะไม่อยู่ในรอบแรก (ปิดไปแล้ว) และไม่เข้าเกณฑ์วันของรอบสอง
-- เงินก้อนนั้นหายไปเงียบๆ ไม่มีอะไรฟ้อง — แบบไม่มีขอบล่าง กะตกค้างจะถูกกวาดเข้ารอบถัดไปเสมอ
--
-- ---------- กันจ่ายซ้ำ ----------
-- payroll_lines.visit_id เป็น PRIMARY KEY = กะหนึ่งอยู่ได้รอบเดียวตลอดกาล
-- กันที่ระดับฐานข้อมูล ไม่ใช่แค่ระดับโค้ด เพราะการจ่ายซ้ำคือเงินที่หายออกจากบริษัทจริงๆ
-- ============================================================================

CREATE TABLE IF NOT EXISTS payroll_runs (
  run_id       TEXT PRIMARY KEY,              -- PAY-0001

  period_month TEXT NOT NULL,                 -- 'YYYY-MM' เดือนของรอบ (ไว้จัดกลุ่ม/ทำรายงาน)
  round_no     INTEGER NOT NULL CHECK (round_no BETWEEN 1 AND 3),
  -- วันตัดรอบ: กะที่เช็คอินถึงวันนี้ (เวลาไทย) และอนุมัติแล้วจะถูกกวาดเข้ารอบ ไม่มีขอบล่าง
  period_to    TEXT NOT NULL,                 -- 'YYYY-MM-DD'

  -- draft = ร่าง ปรับได้/ลบได้ · paid = จ่ายแล้ว ล็อกทั้งรอบ · cancelled = ยกเลิก (กะกลับเข้ากองรอจ่าย)
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'paid', 'cancelled')),
  pay_date     TEXT,                          -- วันที่จ่ายจริง (มีเมื่อปิดรอบ)
  method       TEXT,                          -- ช่องทางจ่าย เป็นข้อความอิสระ (เงินสด/โอน)
  note         TEXT,

  -- ผู้ทำรายการ เก็บชื่อ ณ ตอนนั้นคู่กับรหัส แบบเดียวกับใบแจ้งหนี้ — คนกดอาจลาออกทีหลัง
  created_by      TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  created_by_name TEXT,
  paid_by         TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  paid_by_name    TEXT,

  created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);
-- ผู้ยกเลิกรอบ — ยกเลิกแล้วก้อนเงินทั้งหมดกลับเข้ากองรอจ่าย ต้องตอบได้ว่าใครสั่ง (ตรวจรอบ 6 พ.ย. 2569)
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS cancelled_by      TEXT
  REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS cancelled_by_name TEXT;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS cancelled_at      TEXT;

-- เดือนหนึ่งมีรอบที่ 1/2/3 ได้อย่างละครั้ง — ยกเว้นรอบที่ยกเลิกไปแล้ว (เปิดรอบเดิมใหม่ได้)
CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_runs_period
  ON payroll_runs (period_month, round_no) WHERE status <> 'cancelled';

-- ---------- สลิปหนึ่งใบต่อพนักงานหนึ่งคนในรอบนั้น ----------
-- ตัวเลขบนสลิปถูกตรึงไว้ตอนสร้างรอบ ไม่ได้คิดสดจากกะทุกครั้งที่เปิดดู
-- (payroll_lines อาจหายไปถ้าเคสถูกลบทิ้ง — สลิปที่จ่ายไปแล้วต้องยังอ่านออกว่าจ่ายไปเท่าไหร่)
CREATE TABLE IF NOT EXISTS payroll_items (
  item_id       INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id        TEXT NOT NULL REFERENCES payroll_runs (run_id) ON DELETE CASCADE ON UPDATE CASCADE,

  employee_id   TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  employee_name TEXT NOT NULL,               -- ชื่อ ณ ตอนจ่าย

  shifts        INTEGER NOT NULL DEFAULT 0 CHECK (shifts >= 0),
  minutes       INTEGER NOT NULL DEFAULT 0 CHECK (minutes >= 0),
  total_pay     DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (total_pay >= 0),

  created_at    TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

-- คนหนึ่งมีสลิปได้ใบเดียวต่อรอบ
CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_items_run_employee
  ON payroll_items (run_id, employee_id);

-- ---------- กะไหนอยู่ในสลิปไหน ----------
-- visit_id เป็น PK = กะหนึ่งเข้าได้รอบเดียวตลอดกาล (แถวนี้คือ "หลักฐานว่ากะนี้จ่ายไปแล้ว")
-- amount ตรึงยอด ณ วันสร้างรอบ — ปรับค่าจ้างของเคสทีหลังแล้วสลิปที่จ่ายไปต้องไม่ขยับตาม
--   (หลักการเดียวกับ bill_to_* ของใบแจ้งหนี้ที่เป็นสำเนา ณ วันออกใบ)
-- ยกเลิกรอบ = ลบแถวพวกนี้ทิ้ง กะจึงกลับเข้ากองรอจ่ายเองโดยอัตโนมัติ
CREATE TABLE IF NOT EXISTS payroll_lines (
  visit_id INTEGER PRIMARY KEY REFERENCES case_visits (visit_id) ON DELETE CASCADE,
  item_id  INTEGER NOT NULL REFERENCES payroll_items (item_id) ON DELETE CASCADE,
  amount   DOUBLE PRECISION NOT NULL CHECK (amount >= 0)
);

CREATE INDEX IF NOT EXISTS idx_payroll_lines_item ON payroll_lines (item_id);

-- ============================================================================
-- เงินเดือนประจำถูกเอาออกจากระบบ — พนักงานได้ค่าตอบแทนจาก "กะที่ไปทำจริง" อย่างเดียว
--
-- ช่อง base_salary ไม่เคยถูกใช้คิดเงินเลยแม้แต่ที่เดียว (ค่าตอบแทนคิดจาก case_visits.staff_pay
-- ทั้งหมด ดู attendanceReport) มันจึงเป็นตัวเลขที่โชว์อยู่ในแฟ้มพนักงานโดยไม่มีความหมาย
-- และอ่านแล้วเข้าใจผิดได้ว่าคนนี้มีเงินเดือนประจำด้วย
--
-- DROP ... IF EXISTS จึงเงียบบนฐานใหม่ที่ไม่เคยมีคอลัมน์นี้ (ลบออกจาก CREATE TABLE ข้างบนแล้ว)
-- ============================================================================
ALTER TABLE employees DROP COLUMN IF EXISTS base_salary;

-- ============================================================================
-- ค่าจ้างพนักงาน = "ก้อนเดียวต่อเคส" ไม่ใช่ยอดต่อครั้ง
--
-- ของเดิมเอา cases.staff_pay หารด้วยจำนวนกะที่นัดไว้ (เคส 20,000 นัด 10 ครั้ง = ครั้งละ 2,000)
-- ซึ่งผิดกับวิธีตกลงงานจริง: ราคาที่ตกลงกันคือค่าจ้างของ "งานทั้งชิ้น" ไม่ใช่ค่าแรงรายครั้ง
-- และการหารทำให้ตัวเลขไม่นิ่ง เพราะตัวหารคือจำนวนกะที่ยังไม่ยกเลิก ซึ่งขยับได้ตลอด —
-- เพิ่มกะทีหลังยอดของกะที่ทำไปแล้วลดลง · ยกเลิกกะแล้วยอดของกะที่เหลือพองขึ้น
-- ทั้งสองอย่างเกิดย้อนหลังกับงานที่ทำไปแล้ว โดยไม่มีใครสั่งและไม่มีอะไรฟ้อง
--
-- ตารางนี้แทนที่กลไกนั้นด้วยการกระทำที่ชัดเจนหนึ่งครั้ง: ผู้จัดการ "ปล่อยค่าจ้าง" ของเคส
-- ระบุยอดเอง (ปริยาย = ยอดคงเหลือของเคส) แล้วระบบแบ่งให้ตามจำนวนกะที่แต่ละคนทำจริง
--
-- ปล่อยได้หลายครั้งต่อเคส — เคสที่ลากข้ามเดือนจึงทยอยจ่ายได้ ไม่ต้องรอปิดเคสถึงจะได้เงิน
-- และยอดที่ปล่อยแล้วเป็นตัวเลขตายตัวทันที (amount ในแถวนี้) ไม่คิดสดจากอะไรอีกเลย
-- ============================================================================
CREATE TABLE IF NOT EXISTS case_payouts (
  payout_id     INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id       TEXT NOT NULL REFERENCES cases (case_id) ON DELETE CASCADE ON UPDATE CASCADE,

  -- ผู้รับ เก็บชื่อ ณ ตอนปล่อยคู่กับรหัส แบบเดียวกับสลิป/ใบแจ้งหนี้ (คนรับอาจลาออกทีหลัง)
  employee_id   TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  employee_name TEXT NOT NULL,

  amount        DOUBLE PRECISION NOT NULL CHECK (amount >= 0),
  -- ฐานที่ใช้แบ่ง ณ ตอนปล่อย — เก็บไว้อธิบายที่มาของยอด ไม่ได้เอาไปคิดเงินซ้ำ
  shifts        INTEGER NOT NULL DEFAULT 0 CHECK (shifts >= 0),
  minutes       INTEGER NOT NULL DEFAULT 0 CHECK (minutes >= 0),

  released_at      TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  released_by      TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  released_by_name TEXT,
  note             TEXT
);

CREATE INDEX IF NOT EXISTS idx_case_payouts_case     ON case_payouts (case_id);
CREATE INDEX IF NOT EXISTS idx_case_payouts_employee ON case_payouts (employee_id, released_at);

-- ---------- งวดที่เท่าไหร่ของเคสนี้ ----------
--
-- ค่าจ้างหนึ่งเคสแบ่งจ่ายได้ไม่เกิน 5 งวด (เช่น เคส 20,000 → งวดแรก 7,000 · งวดที่สอง 13,000)
-- ปกติจ่ายทีเดียวจบ (1 งวด) การซอยเป็นหลายงวดคือกรณีที่ตกลงกันไว้เป็นพิเศษ
-- เลขงวดนับ "ต่อเคส" ไม่ใช่ต่อคน: การกดปล่อยหนึ่งครั้งสร้างหลายแถว (คนละแถวต่อผู้รับ)
-- แต่ทุกแถวในครั้งนั้นเป็นงวดเดียวกัน เพราะสิ่งที่ตกลงกันคือ "เคสนี้แบ่งจ่ายกี่ครั้ง"
-- ไม่ใช่ "คนนี้รับเงินกี่ครั้ง"
--
-- ไม่ใส่เพดาน 3 เป็น CHECK ที่ฐานข้อมูล เพราะเคสเก่าที่เกิดก่อนกติกานี้ปล่อยมาแล้วกี่ครั้งก็ได้
-- (migrate.js ไล่เติมเลขงวดย้อนหลังตามเวลาที่ปล่อย) ถ้าใส่ CHECK ข้อมูลจริงที่มีอยู่จะเข้าไม่ได้
-- เพดานจึงบังคับที่ชั้นแอป (ดู MAX_INSTALLMENTS ใน cases/repo.js) ซึ่งกันเฉพาะการปล่อยครั้งใหม่
ALTER TABLE case_payouts ADD COLUMN IF NOT EXISTS installment_no INTEGER NOT NULL DEFAULT 1 CHECK (installment_no >= 1);

CREATE INDEX IF NOT EXISTS idx_case_payouts_installment ON case_payouts (case_id, installment_no);

-- ---------- กำหนดจ่ายของงวด ----------
--
-- ผู้จัดการตกลงกับพนักงานว่า "งวดนี้จ่ายวันไหน" ตั้งแต่ตอนปล่อย ไม่ใช่ไปรู้เอาตอนโอนจริง —
-- เคสที่แบ่งสามงวดคือการนัดจ่ายสามครั้ง ถ้าไม่มีวันนัดติดอยู่กับงวด พนักงานถามได้อย่างเดียวว่า
-- "เมื่อไหร่จะได้" แล้วไม่มีใครตอบได้จากในระบบเลย
--
-- ต่างจาก payroll_runs.pay_date ซึ่งเป็น "วันที่โอนเงินออกไปจริง" ของทั้งรอบ:
-- อันนี้คือวันที่ตั้งใจไว้ (แผน) อีกอันคือวันที่เกิดขึ้นจริง (ผล) — สองอย่างนี้ไม่ตรงกันได้
-- และการเก็บแยกกันคือสิ่งเดียวที่ทำให้ตอบได้ว่า "จ่ายช้ากว่านัดไปกี่วัน"
--
-- ว่างได้ = ยังไม่ได้นัด (ของเก่าที่ปล่อยก่อนมีช่องนี้ทั้งหมดเป็น NULL ซึ่งถูกต้องตามความจริง)
ALTER TABLE case_payouts ADD COLUMN IF NOT EXISTS due_date TEXT;

-- รหัสคำขอหนึ่งค่าแทนการกดปล่อยหนึ่งครั้ง (งวดหลายคนเก็บรหัสไว้ที่แถวแรกเพียงแถวเดียว)
ALTER TABLE case_payouts ADD COLUMN IF NOT EXISTS request_id UUID;
CREATE UNIQUE INDEX IF NOT EXISTS uq_case_payouts_request_id
  ON case_payouts (request_id) WHERE request_id IS NOT NULL;

-- ============================================================================
-- ส่วนแบ่งค่าจ้างที่ตกลงกันไว้ของเคส — "เคสนี้ ใครได้เท่าไหร่"
--
-- ค่าจ้างของเคส (cases.staff_pay) คือเงินที่เหลือหลังหักส่วนของบริษัทออกจากค่าบริการแล้ว
-- (ส่วนของบริษัท = fee - staff_pay ไม่ได้เก็บเป็นช่องของตัวเอง เพราะเลขที่สามที่ต้องคอยให้ตรง
--  กับอีกสองตัวคือเลขที่ผิดได้เงียบๆ — คำนวณตอนอ่านแล้วมันผิดไม่ได้เลย)
--
-- ค่าปริยายคือ "หารเท่ากันทุกคนที่ทำงานในเคส" — สองคนคนละครึ่ง สามคนหารสาม
-- ตารางนี้มีไว้เก็บ "ข้อตกลงที่ต่างจากนั้น" เท่านั้น เช่น เคสค่าจ้าง 15,000 ที่ตกลงกันว่า
-- คนที่ลงแรงมากกว่ารับ 9,000 อีกคนรับ 6,000 — เคสที่หารเท่ากันตามปกติจะไม่มีแถวที่นี่เลย
--
-- ทำไมไม่เก็บเป็นเปอร์เซ็นต์: คนตกลงกันเป็นบาท ("เธอ 9 พัน ฉัน 6 พัน") ไม่ใช่ 60/40
-- ถ้าเก็บเป็นสัดส่วนแล้วแปลงกลับ ตัวเลขที่โผล่บนหน้าจอจะไม่ใช่ตัวเลขที่คุยกันไว้
-- (ผลรวมต้องเท่ากับ staff_pay ตอนตั้ง ถ้าค่าจ้างของเคสถูกแก้ทีหลังจนไม่ตรง หน้าจอจะฟ้องให้ตั้งใหม่)
--
-- ข้อตกลงนี้เป็นตัวถ่วงน้ำหนักของทุกงวด ไม่ใช่ของงวดใดงวดหนึ่ง — ปล่อยงวดแรก 7,000
-- ก็แบ่งตามสัดส่วน 9:6 ของงวดนั้น แล้วงวดถัดไปไล่ชดเชยจนจบเคสได้ 9,000/6,000 พอดี
-- ============================================================================
CREATE TABLE IF NOT EXISTS case_pay_shares (
  case_id     TEXT NOT NULL REFERENCES cases (case_id) ON DELETE CASCADE ON UPDATE CASCADE,
  -- ลบพนักงานออกจากทะเบียน = ข้อตกลงของเขาหายไปด้วย (ผลรวมจะไม่ตรงแล้วหน้าจอจะฟ้องให้ตั้งใหม่)
  employee_id TEXT NOT NULL REFERENCES employees (employee_id) ON DELETE CASCADE ON UPDATE CASCADE,

  -- 0 ได้ = ตกลงกันว่าคนนี้ไม่รับค่าจ้างของเคสนี้ (ต่างจาก "ยังไม่ได้ตั้ง" ซึ่งคือไม่มีแถว)
  share       DOUBLE PRECISION NOT NULL CHECK (share >= 0),

  updated_at      TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'),
  updated_by      TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  updated_by_name TEXT,

  PRIMARY KEY (case_id, employee_id)
);

-- ---------- ยอดที่ปล่อยแล้วก้อนไหน อยู่ในสลิปใบไหน ----------
-- payout_id เป็น PK = ยอดหนึ่งก้อนเข้าได้รอบเดียวตลอดกาล (ตัวกันจ่ายซ้ำ หลักการเดียวกับ payroll_lines เดิม)
-- ยกเลิกรอบ = ลบแถวพวกนี้ทิ้ง ยอดจึงกลับเข้ากองรอจ่ายเองโดยอัตโนมัติ
CREATE TABLE IF NOT EXISTS payroll_payout_lines (
  payout_id INTEGER PRIMARY KEY REFERENCES case_payouts (payout_id) ON DELETE CASCADE,
  item_id   INTEGER NOT NULL REFERENCES payroll_items (item_id) ON DELETE CASCADE,
  amount    DOUBLE PRECISION NOT NULL CHECK (amount >= 0)
);

CREATE INDEX IF NOT EXISTS idx_payroll_payout_lines_item ON payroll_payout_lines (item_id);

-- ---------- payroll_lines (รายกะ) = ของเดิม เก็บไว้อ่านอย่างเดียว ----------
-- รอบที่จ่ายไปแล้วก่อนเปลี่ยนวิธีคิด ยังต้องกางดูได้ว่ายอดมาจากกะไหนบ้าง จึงไม่ลบตารางทิ้ง
-- แต่จะไม่มีแถวใหม่เกิดขึ้นอีก — เส้นทางเงินทั้งหมดย้ายไป case_payouts แล้ว

-- ---------- แบบประเมินความพึงพอใจจากญาติผู้รับบริการ ----------
--
-- ญาติกรอกจากหน้าสาธารณะ (ไม่ต้อง login) ที่เปิดจากลิงก์เฉพาะตัวของพนักงานคนนั้น
-- ลิงก์ชี้ด้วย review_token ที่สุ่มมา ไม่ใช่ employee_id เพราะ EMP-0001, EMP-0002 เรียงเป็นลำดับ
-- และโผล่อยู่ทุกหน้าจอ — ใครก็ไล่ยิงคะแนนใส่พนักงานทีละคนได้ครบทั้งบริษัทในคำสั่งเดียว
-- token ยังเพิกถอนได้ด้วย (ออกใบใหม่ = ลิงก์เดิมตาย) ต่างจากรหัสพนักงานที่ห้ามแก้ตลอดอายุบัญชี
ALTER TABLE employees ADD COLUMN IF NOT EXISTS review_token TEXT;
-- วันออกลิงก์แยกจาก updated_at ของแฟ้มพนักงาน เพราะการแก้เบอร์/ที่อยู่ภายหลัง
-- ต้องไม่ต่ออายุลิงก์สาธารณะที่แจกไปแล้วโดยไม่ตั้งใจ
ALTER TABLE employees ADD COLUMN IF NOT EXISTS review_token_issued_at TEXT;

-- ฐานเดิมไม่มีวันออกลิงก์ ใช้ updated_at เป็นหลักฐานเก่าที่ดีที่สุดเพียงครั้งเดียวตอน migrate
-- จากนี้ทุกการออก/หมุน token จะเขียน review_token_issued_at เอง
UPDATE employees
SET review_token_issued_at = updated_at
WHERE review_token IS NOT NULL AND review_token_issued_at IS NULL;

-- partial index เพราะคนที่ยังไม่เคยออกลิงก์มีได้หลายคน (NULL ไม่ชนกัน) — เขาแค่ยังไม่มีลิงก์
CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_review_token
  ON employees (review_token) WHERE review_token IS NOT NULL;

-- 1 แถว = แบบประเมิน 1 ใบ ที่ญาติกรอกให้พนักงาน 1 คน
--
-- คะแนนแยกเป็นคอลัมน์ละข้อ ไม่ใช่ JSON ก้อนเดียว — ทั้งหน้ารายงานคิดค่าเฉลี่ย
-- รายหัวข้อด้วย AVG() ตรงๆ และ CHECK ระดับฐานข้อมูลกันคะแนนนอกช่วง 1–5 ให้ทุกข้อเท่ากันหมด
--
-- ไม่ผูกกับเคส/กะ โดยตั้งใจ: ญาติที่กรอกไม่รู้จักรหัสเคส และแบบประเมินเป็นความเห็นต่อ "คน"
-- ไม่ใช่ต่อ "งานชิ้นนั้น" — ชื่อผู้รับบริการ/วันที่รับบริการจึงเป็นข้อความอิสระไว้อ้างอิงเท่านั้น
CREATE TABLE IF NOT EXISTS staff_reviews (
  review_id    INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

  -- ลบพนักงานถาวรแล้วแบบประเมินหายตาม — เป็นความเห็นที่มีความหมายเฉพาะเมื่อผูกกับคนคนนั้น
  employee_id  TEXT NOT NULL REFERENCES employees (employee_id) ON DELETE CASCADE ON UPDATE CASCADE,

  patient_name TEXT,
  service_date TEXT,  -- 'YYYY-MM-DD'

  /* คะแนน 5 = ดีมาก ถึง 1 = ควรปรับปรุงมาก
     ห้าข้อที่ยังใช้อยู่บังคับกรอกครบ ส่วนที่ทำเครื่องหมาย [เลิกใช้] เหลือไว้เก็บใบเก่าเท่านั้น
     (NOT NULL ของกลุ่มหลังถูกปลดในบล็อกใต้ตาราง — ฐานใหม่ที่เพิ่งสร้างก็ต้องปลดเหมือนกัน) */
  q_punctual      SMALLINT NOT NULL CHECK (q_punctual      BETWEEN 1 AND 5),  -- ตรงต่อเวลา/รักษาตามนัด
  q_manner        SMALLINT NOT NULL CHECK (q_manner        BETWEEN 1 AND 5),  -- สุภาพ/บุคลิกภาพ/เอาใจใส่
  q_attentive     SMALLINT NOT NULL CHECK (q_attentive     BETWEEN 1 AND 5),  -- [เลิกใช้] ยุบเข้า q_manner
  q_safety        SMALLINT NOT NULL CHECK (q_safety        BETWEEN 1 AND 5),  -- [เลิกใช้] ยุบเข้า q_professional
  q_professional  SMALLINT NOT NULL CHECK (q_professional  BETWEEN 1 AND 5),  -- มืออาชีพ/ปลอดภัย/ปรับการรักษา
  q_communication SMALLINT NOT NULL CHECK (q_communication BETWEEN 1 AND 5),  -- สื่อสาร + แนะนำการฝึกที่บ้าน
  q_adapt         SMALLINT NOT NULL CHECK (q_adapt         BETWEEN 1 AND 5),  -- [เลิกใช้] ยุบเข้า q_professional
  q_home_advice   SMALLINT NOT NULL CHECK (q_home_advice   BETWEEN 1 AND 5),  -- [เลิกใช้] ยุบเข้า q_communication
  q_progress      SMALLINT NOT NULL CHECK (q_progress      BETWEEN 1 AND 5),  -- [เลิกใช้] ยุบเข้า q_overall
  q_overall       SMALLINT NOT NULL CHECK (q_overall       BETWEEN 1 AND 5),  -- พึงพอใจโดยรวม + พัฒนาการผู้รับบริการ

  impressed  TEXT,  -- สิ่งที่ประทับใจ
  improve    TEXT,  -- สิ่งที่อยากให้ปรับปรุง

  want_again TEXT CHECK (want_again IN ('strongly', 'yes', 'unsure', 'no')),
  recommend  TEXT CHECK (recommend  IN ('definitely', 'yes', 'unsure', 'no')),

  /* ลายนิ้วมือของผู้กรอก — เก็บเป็น hash ไม่ใช่ IP ดิบ เพราะไม่มีใครในระบบต้องใช้ IP จริง
     มีไว้อย่างเดียวคือกันกดส่งซ้ำรัวๆ จากเครื่องเดิม (ดู recentDuplicate ใน reviews/repo.js) */
  ip_hash      TEXT,

  submitted_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

-- ---------- เลิกใช้ห้าข้อ (แบบประเมินย่อจาก 10 ข้อเหลือ 5) ----------
--
-- q_attentive, q_safety, q_adapt, q_home_advice, q_progress ถูกยุบเข้าไปในข้อที่เหลือ
-- (ดูเหตุผลที่ REVIEW_QUESTIONS ใน server/src/reviews/schema.js)
--
-- ปลด NOT NULL แทนการ DROP COLUMN — ใบที่ญาติกรอกไปแล้วต้องไม่หายไปเพราะเราเปลี่ยนแบบฟอร์ม
-- ความเห็นของคนที่สละเวลากรอกให้เป็นของที่ลบแล้วเอาคืนไม่ได้ ต่างจากคอลัมน์ที่แค่ปล่อยว่างไว้
-- แถวใหม่จะมีเฉพาะห้าข้อที่ใช้อยู่ ส่วนคะแนนรวมคิดจากห้าข้อนั้นทั้งแถวเก่าและแถวใหม่ จึงเทียบกันได้
--
-- รันซ้ำได้: DROP NOT NULL บนคอลัมน์ที่ปลดไปแล้วไม่ทำอะไรและไม่ error
ALTER TABLE staff_reviews ALTER COLUMN q_attentive   DROP NOT NULL;
ALTER TABLE staff_reviews ALTER COLUMN q_safety      DROP NOT NULL;
ALTER TABLE staff_reviews ALTER COLUMN q_adapt       DROP NOT NULL;
ALTER TABLE staff_reviews ALTER COLUMN q_home_advice DROP NOT NULL;
ALTER TABLE staff_reviews ALTER COLUMN q_progress    DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_staff_reviews_employee  ON staff_reviews (employee_id);
CREATE INDEX IF NOT EXISTS idx_staff_reviews_submitted ON staff_reviews (submitted_at);
-- คู่ (พนักงาน, ลายนิ้วมือ) เรียงตามเวลา — ใช้ตรวจว่าเครื่องนี้เพิ่งส่งใบให้คนนี้ไปเมื่อกี้หรือเปล่า
CREATE INDEX IF NOT EXISTS idx_staff_reviews_dedupe    ON staff_reviews (employee_id, ip_hash, submitted_at);

-- ---------- บริการที่ใบแจ้งหนี้ออกตาม (จับได้ว่าเคสเปลี่ยนแพ็คเกจหลังออกใบ) ----------
--
-- ใบมัดจำ/ส่วนที่เหลือ และใบที่แตกเป็นรายครั้ง ไม่ถูกซิงก์ตามเคส และไม่ถูกเทียบยอดกับค่าบริการของเคส
-- (ตั้งใจให้ยอดต่างกันอยู่แล้ว) เคสเปลี่ยนแพ็คเกจไปทั้งใบก็ไม่มีอะไรฟ้อง ยอดของแพ็คเกจเดิมค้างอยู่เงียบๆ
-- จึงจดไว้ว่าใบออกตามบริการชุดไหน แล้วเทียบกับของเคสตอนอ่าน — สูตรต้องตรงกับ serviceKeySql ใน invoices/repo.js
--
-- ไม่รวม service_kind: เคสเก่าที่ยังว่างจะถูกเติมให้ตอนเปิดฟอร์มแก้ ทั้งที่แพ็คเกจไม่ได้เปลี่ยน
-- (ตัว id ของแพ็คเกจ/เรทบอกสายอยู่แล้ว เพราะสองสายถูกล้างทิ้งสลับกันเสมอ)
--
-- ใบเก่าเติมจากบริการปัจจุบันของเคส (ไม่รู้ว่าตอนออกเป็นชุดไหน) — เริ่มจับได้ตั้งแต่การเปลี่ยนครั้งถัดไป
-- รันซ้ำได้: แตะเฉพาะแถวที่ยังว่าง
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS service_key TEXT;
UPDATE invoices i
SET service_key = concat_ws('|', COALESCE(c.physio_package_id::text, ''), COALESCE(c.pkg_format_id::text, ''),
                            COALESCE(c.pkg_grade_id::text, ''), COALESCE(c.pkg_staff_tier, ''))
FROM cases c
WHERE c.case_id = i.case_id AND i.service_key IS NULL;

-- ---------- ใบที่ถูกแก้ยอด/ผู้จ่าย/รายการด้วยมือ (การซิงก์ตามเคสต้องไม่ทับ) ----------
-- ของเดิมแก้เคสครั้งใด ใบร่าง/ใบที่ออกแล้วถูกเขียนทับยอด ส่วนลด ผู้จ่าย และรายการบริการใหม่หมด
-- ส่วนลดพิเศษหรือชื่อผู้จ่ายที่ฝ่ายบัญชีแก้ไว้ในใบจึงหายเงียบๆ ทุกครั้งที่มีคนแก้อะไรก็ได้ในเคส
-- ธงนี้ตั้งตอนแก้ช่องเหล่านั้นที่ใบเอง แล้วการซิงก์อัตโนมัติจะข้ามใบนั้น (ป้าย "ไม่ตรงกับเคส" ยังขึ้นตามปกติ)
-- กด "ดึงข้อมูลจากเคส" ที่ใบ = ตั้งใจให้เคสชนะ จึงล้างธงไปพร้อมกัน · ใบเก่าเริ่มเป็น FALSE (พฤติกรรมเดิม)
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS manual_edit BOOLEAN NOT NULL DEFAULT FALSE;

-- ---------- กะที่บรรทัดในใบรายครั้งเก็บเงินไปแล้ว ----------
-- ไม่มีตัวนี้ ออกใบตามกะสองรอบช่วงวันซ้อนกัน (หรือกดออกซ้ำ) กะเดียวกันถูกเก็บเงินสองใบ
-- ไม่ผูก FK เหตุผลเดียวกับทั้งตาราง (ลบกะแล้วใบที่ส่งไปต้องไม่เปลี่ยน) — ใช้แค่กันออกซ้ำ
-- บรรทัดเก่า/บรรทัดอุปกรณ์เสริมเป็น NULL (ไม่รู้ว่ามาจากกะไหน — เริ่มกันได้ตั้งแต่ใบถัดไป)
ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS visit_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_invoice_items_visit ON invoice_items (visit_id) WHERE visit_id IS NOT NULL;

-- ==========================================================================
-- ย้ายข้อมูลก่อนลบ (ต้องอยู่ท้ายไฟล์เสมอ — ตารางปลายทางถูกสร้างไปแล้วถึงตรงนี้)
--
-- เดิม migration ลบคอลัมน์ข้อมูลสุขภาพของ customers และ DROP TABLE packages ทิ้งตรงๆ
-- โดยไม่มีขั้นย้ายข้อมูล ฐานที่ยังมีของเก่าอยู่จริงจะเสียข้อมูลถาวรตั้งแต่รัน migrate ครั้งแรก
-- และเงียบสนิทเพราะ IF EXISTS ไม่ได้แปลว่า "ไม่มีข้อมูล" แต่แปลว่า "ไม่มีคอลัมน์"
--
-- ใช้ DO + EXECUTE เพราะอ้างชื่อคอลัมน์ที่อาจไม่มีอยู่แล้วตรงๆ ไม่ได้ (SQL parse ไม่ผ่าน)
-- ทั้งบล็อกรันซ้ำได้: รอบสองคอลัมน์หายไปแล้ว เงื่อนไข IF จึงเป็นเท็จและข้ามทั้งก้อน
-- ==========================================================================
DO $migrate_customer_health$
DECLARE
  col TEXT;
  moved INTEGER;
BEGIN
  FOREACH col IN ARRAY ARRAY['weight_kg', 'height_cm', 'medical_history', 'allergies', 'blood_type', 'medical_rights']
  LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'customers' AND column_name = col
    ) THEN
      /* เติมเฉพาะช่องที่แฟ้มผู้รับบริการยังว่าง — ของที่กรอกใหม่ในแฟ้มถือว่าใหม่กว่าและถูกกว่าเสมอ
         ผู้ว่าจ้างหนึ่งคนมีผู้รับบริการได้หลายคน (พ่อ+แม่) ข้อมูลชุดเดิมจึงถูกก๊อปให้ทุกแฟ้มที่ผูกอยู่
         ซึ่งถูกกว่าการเดาว่าเป็นของใครคนเดียวแล้วทิ้งของที่เหลือ */
      EXECUTE format(
        'UPDATE patients p SET %1$I = c.%1$I
         FROM customers c
         WHERE p.customer_id = c.customer_id AND p.%1$I IS NULL AND c.%1$I IS NOT NULL',
        col
      );
      GET DIAGNOSTICS moved = ROW_COUNT;
      IF moved > 0 THEN
        RAISE NOTICE 'ย้าย customers.% เข้าแฟ้มผู้รับบริการ % แถว', col, moved;
      END IF;

      EXECUTE format('ALTER TABLE customers DROP COLUMN %I', col);
    END IF;
  END LOOP;
END
$migrate_customer_health$;

-- แพ็คเกจโมเดลเดิม: เก็บเข้ากรุแทนการลบ (FK จาก cases.package_id ตามไปเองตอนเปลี่ยนชื่อ)
DO $archive_packages$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name = 'packages')
     AND NOT EXISTS (SELECT 1 FROM information_schema.tables
                     WHERE table_schema = 'public' AND table_name = 'packages_archived')
  THEN
    ALTER TABLE packages RENAME TO packages_archived;
    RAISE NOTICE 'เก็บตาราง packages เข้ากรุเป็น packages_archived แล้ว (ไม่ได้ลบทิ้ง)';
  END IF;
END
$archive_packages$;

-- ============================================================================
-- อุปกรณ์เสริมของเคส (เช่น เตียงลม ที่นอนกันแผลกดทับ รถเข็น) — คิดเงินแยกจากค่าบริการ
--
-- เก็บเป็นรายการ [{ name, kind: 'rent'|'sale', quantity, unit_price }] ในเคส แล้วคัดลอกลงใบแจ้งหนี้ตอนออก/ซิงก์
-- ข้อมูลเดิมที่ไม่มี kind ถูก normalize เป็น rent ตอนอ่าน/บันทึก จึงไม่ต้อง migrate JSONB ด้วยมือ
-- (snapshot แบบเดียวกับยอดเงินอื่นในใบ — ใบที่ออกไปแล้วต้องไม่ขยับเองเมื่อเคสถูกแก้ทีหลัง)
-- ยอดสุทธิของใบ = ค่าบริการของเคส (fee) + ผลรวมอุปกรณ์เสริม
-- ============================================================================
ALTER TABLE cases    ADD COLUMN IF NOT EXISTS addons JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS addons JSONB NOT NULL DEFAULT '[]'::jsonb;

-- แผนมัดจำที่แบ่งไว้ก่อนมีการย้ายอุปกรณ์เสริม: อุปกรณ์ค้างอยู่ที่ใบมัดจำ ส่วนใบส่วนที่เหลือว่าง
-- ย้ายไปไว้ที่ใบส่วนที่เหลือ ให้แยกบรรทัดออกจากค่าแพ็คเกจได้ (แตะเฉพาะคู่ที่ยังไม่ย้าย จึงรันซ้ำได้)
WITH moved AS (
  UPDATE invoices b
  SET addons = d.addons
  FROM invoices d
  WHERE b.parent_invoice_id = d.invoice_id
    AND b.billing_kind = 'balance' AND d.billing_kind = 'deposit'
    AND d.addons <> '[]'::jsonb AND b.addons = '[]'::jsonb
  RETURNING d.invoice_id
)
UPDATE invoices SET addons = '[]'::jsonb WHERE invoice_id IN (SELECT invoice_id FROM moved);

-- ============================================================================
-- ต่อเคส (ลูกค้าใช้บริการต่อเนื่อง) — รอบใหม่เป็นเคสใหม่ของตัวเอง ผูกกลับไปหารอบก่อน
--
-- ไม่ต่อในเคสเดิม เพราะค่าบริการ/ค่าจ้างเหมา/ใบแจ้งหนี้/งวดค่าจ้างเป็นก้อนเดียวต่อเคส
-- ต่อในเคสเดิมแล้วใบที่ชำระไปแล้วกับยอดค่าจ้างของรอบก่อนจะปนกับรอบใหม่
--
-- renewed_from = เคสรอบก่อน (ลบเคสต้นทางแล้วรอบนี้ยังอยู่ แค่หลุดจากสาย)
-- round_no     = รอบที่เท่าไรของสายนี้ (เคสแรก = 1) — เก็บไว้เลย ไม่ไล่นับย้อนทุกครั้งที่อ่าน
-- ============================================================================
ALTER TABLE cases ADD COLUMN IF NOT EXISTS renewed_from TEXT
  REFERENCES cases (case_id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS round_no INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_cases_renewed_from ON cases (renewed_from) WHERE renewed_from IS NOT NULL;

-- ---------- เข้าระบบด้วย LINE (22 ต.ค. 2569) ----------
-- LINE userId ของพนักงาน ผูกครั้งแรกด้วยการ login รหัสผ่าน 1 ครั้ง (ดู server/src/lib/lineBridge.js)
ALTER TABLE employees ADD COLUMN IF NOT EXISTS line_user_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_line_user ON employees (line_user_id) WHERE line_user_id IS NOT NULL;

-- เซสชันที่ถูกกดออกจากระบบ (ตรวจรอบ 20) — token เป็นแบบไม่เก็บสถานะ ล้างคุกกี้จึงหยุดได้แค่เบราว์เซอร์ตัวนั้น
-- เก็บเฉพาะใบที่ถูกตัด อายุเท่าที่ token เหลือ (≤8 ชม.) · requireAuth อ่านในคิวรีเดียวกับที่อ่านพนักงาน
CREATE TABLE IF NOT EXISTS revoked_sessions (
  jti        TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);

-- ============================================================================
-- รหัสเคส = รหัสผู้รับบริการ (KN) — เลิกใช้รหัสเคส VN ที่กรอกแยก (ดร.ธงชัย 28 ต.ค. 2569)
-- เคสแรกของคน = KN690202463 · เคสถัดไป = KN690202463-R2, -R3 … (-R ใช้ภายใน หน้าจอแสดงแค่ KN)
-- ดู server/src/cases/caseCode.js
--
-- แปลงเคสเก่า (VN… / CASE-xxxx) ที่ผูกผู้รับบริการแล้วให้เป็นรหัสแบบใหม่ ไล่ตามวันเปิดเคส
-- เคสเก่าสุดของคนนั้นได้รหัส KN ตรงๆ (ถ้ายังว่าง) ที่เหลือเรียง -R2, -R3 ตามลำดับ
-- ทุกตารางที่อ้างเคสเป็น ON UPDATE CASCADE กะ/ใบแจ้งหนี้/ค่าจ้าง/รายงาน/ญาติ จึงตามไปเอง
-- รันซ้ำได้: เคสที่ใช้รหัสแบบใหม่อยู่แล้วไม่ถูกแตะ · เคสที่ยังไม่ผูกผู้รับบริการคงรหัสเดิม
-- ============================================================================
DO $$
DECLARE
  r      RECORD;
  target TEXT;
  n      INTEGER;
BEGIN
  FOR r IN
    SELECT case_id, patient_id FROM cases
    WHERE patient_id IS NOT NULL
      AND case_id <> patient_id
      AND case_id NOT LIKE patient_id || '-R%'
    ORDER BY created_at, case_id
  LOOP
    target := r.patient_id;
    n := 1;
    WHILE EXISTS (SELECT 1 FROM cases WHERE case_id = target) LOOP
      n := n + 1;
      target := r.patient_id || '-R' || n;
    END LOOP;
    UPDATE cases SET case_id = target WHERE case_id = r.case_id;
    RAISE NOTICE 'เปลี่ยนรหัสเคส % → %', r.case_id, target;
  END LOOP;
END $$;

-- ============================================================================
-- เลข VN (visit number) = เลขของครั้งที่ให้บริการ — ระบบออกเอง (ดร.ธงชัย 28 ต.ค. 2569)
-- รูปแบบเดิม VN + ปี พ.ศ. 2 หลัก + เลขรัน 7 หลัก · ตัวนับ id_counters 'vn:YY'
--   กายภาพ  = หนึ่งนัดหนึ่ง VN (case_visits.vn) · Homecare = หนึ่งเคสหนึ่ง VN (cases.vn)
--   หัตถการ = หนึ่งรายการหนึ่ง VN (อยู่ในรายการ addons ของเคส kind = 'procedure')
-- ดู server/src/cases/visitNumbers.js · ของเก่าเติมย้อนหลังใน db/migrate.js
-- ============================================================================
ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS vn TEXT;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS vn TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_case_visits_vn ON case_visits (vn) WHERE vn IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_cases_vn ON cases (vn) WHERE vn IS NOT NULL;

-- ============================================================================
-- ใบเสร็จ · ใบลดหนี้ / ใบเพิ่มหนี้ · คืนเงิน (ดร.ธงชัย 4 พ.ย. 2569)
--
-- รับเงิน 1 ครั้ง = ใบเสร็จ 1 ใบ (เดิมมีใบเสร็จเฉพาะตอนจ่ายครบ ใช้เลขเดียวกับใบแจ้งหนี้)
-- ใบที่ออกแล้วห้ามแก้ยอดตรง ๆ — ลดยอดออกใบลดหนี้ (CN) เพิ่มยอดออกใบเพิ่มหนี้ (DN)
-- ลดหนี้จนเงินที่รับไว้เกินยอดใหม่ = บันทึกคืนเงินพร้อมกันทันที (ไม่เก็บเป็นเครดิต)
-- เลขที่ HC-RC / HC-CN / HC-DN + วันที่ + เลขรันต่อเนื่องไม่รีเซ็ต (ดู nextDocId ใน db/index.js)
--
-- ต้องตรงกับ DDL ใน invoices/ledger.js (สร้างซ้ำแบบ lazy ที่นั่น กันโค้ดขึ้นก่อน migrate)
-- invoice_id ไม่ CASCADE โดยตั้งใจ: ใบที่มีเอกสารต่อท้ายแล้วลบไม่ได้ในระดับฐานข้อมูล
-- ใบเสร็จย้อนหลังของรับเงินเก่าเติมใน db/migrate.js (ต้องใช้ตัวนับเลขที่ ทำใน SQL ล้วนไม่ได้)
-- ============================================================================
CREATE TABLE IF NOT EXISTS receipts (
  receipt_id      TEXT PRIMARY KEY,
  invoice_id      TEXT NOT NULL REFERENCES invoices (invoice_id) ON UPDATE CASCADE,
  payment_id      INTEGER,   -- ไม่ผูก FK: ยกเลิกรายการรับเงินแล้วแถวรับเงินหาย แต่ใบเสร็จต้องอยู่ต่อเป็น 'voided'
  amount          DOUBLE PRECISION NOT NULL CHECK (amount > 0),
  paid_at         TEXT NOT NULL,
  method          TEXT,
  is_deposit      BOOLEAN NOT NULL DEFAULT FALSE,
  bill_to_name    TEXT NOT NULL,
  bill_to_tax_id  TEXT,
  bill_to_address TEXT,
  balance_after   DOUBLE PRECISION NOT NULL,  -- ยอดค้างหลังรับครั้งนี้
  status          TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'voided')),
  void_reason     TEXT,
  voided_by       TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  voided_by_name  TEXT,
  voided_at       TEXT,
  issued_by       TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  issued_by_name  TEXT,
  created_at      TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_receipts_payment ON receipts (payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_receipts_invoice ON receipts (invoice_id, receipt_id);

CREATE TABLE IF NOT EXISTS invoice_adjustments (
  note_id           TEXT PRIMARY KEY,
  invoice_id        TEXT NOT NULL REFERENCES invoices (invoice_id) ON UPDATE CASCADE,
  kind              TEXT NOT NULL CHECK (kind IN ('credit', 'debit')),  -- credit = ลดหนี้ · debit = เพิ่มหนี้
  amount            DOUBLE PRECISION NOT NULL CHECK (amount > 0),
  reason            TEXT NOT NULL,
  items             JSONB NOT NULL DEFAULT '[]'::jsonb,
  ref_receipt_id    TEXT,
  issue_date        TEXT NOT NULL,
  total_before      DOUBLE PRECISION NOT NULL,  -- ยอดสุทธิก่อน/หลังเอกสารนี้ ไว้พิมพ์บนใบ
  total_after       DOUBLE PRECISION NOT NULL,
  bill_to_name      TEXT NOT NULL,
  bill_to_tax_id    TEXT,
  bill_to_address   TEXT,
  status            TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'cancelled')),
  cancel_reason     TEXT,
  cancelled_by      TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  cancelled_by_name TEXT,
  cancelled_at      TEXT,
  issued_by         TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  issued_by_name    TEXT,
  created_at        TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);
CREATE INDEX IF NOT EXISTS idx_invoice_adjustments_invoice ON invoice_adjustments (invoice_id, note_id);

CREATE TABLE IF NOT EXISTS invoice_refunds (
  refund_id        INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_id       TEXT NOT NULL REFERENCES invoices (invoice_id) ON UPDATE CASCADE,
  note_id          TEXT REFERENCES invoice_adjustments (note_id) ON UPDATE CASCADE,
  amount           DOUBLE PRECISION NOT NULL CHECK (amount > 0),
  refunded_at      TEXT NOT NULL,
  method           TEXT,
  note             TEXT,
  refunded_by      TEXT REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE,
  refunded_by_name TEXT,
  created_at       TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);
CREATE INDEX IF NOT EXISTS idx_invoice_refunds_invoice ON invoice_refunds (invoice_id, refund_id);

-- ---------- ชุด A แผนแก้ระบบการเงิน (4 พ.ย. 2569) — ต้องตรงกับท้าย DDL ใน invoices/ledger.js ----------
-- เงินคืนมีเลขเอกสาร HC-PV (ใบสำคัญจ่าย) และสถานะของตัวเอง
-- voided = ยกเลิกพร้อมใบลดหนี้ของมัน ยกเลิกแยกเดี่ยวไม่ได้ (ยกเลิกแค่เงินคืน = รับเงินเกินยอดทันที)
-- edit_log = ค่าก่อนแก้วันที่/ช่องทาง/หมายเหตุ ทุกครั้ง · เลข PV ย้อนหลังของเงินคืนเก่าเติมใน db/migrate.js
ALTER TABLE invoice_refunds ADD COLUMN IF NOT EXISTS refund_doc_id TEXT;
ALTER TABLE invoice_refunds ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'
  CHECK (status IN ('active', 'voided'));
ALTER TABLE invoice_refunds ADD COLUMN IF NOT EXISTS void_reason TEXT;
ALTER TABLE invoice_refunds ADD COLUMN IF NOT EXISTS voided_by TEXT
  REFERENCES employees (employee_id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE invoice_refunds ADD COLUMN IF NOT EXISTS voided_by_name TEXT;
ALTER TABLE invoice_refunds ADD COLUMN IF NOT EXISTS voided_at TEXT;
ALTER TABLE invoice_refunds ADD COLUMN IF NOT EXISTS edit_log JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoice_refunds_doc ON invoice_refunds (refund_doc_id) WHERE refund_doc_id IS NOT NULL;

-- ประเภทใบลดหนี้/เพิ่มหนี้ แยกส่วนลดออกจากหนี้สูญในรายงาน · ของเก่าทั้งหมด = other
ALTER TABLE invoice_adjustments ADD COLUMN IF NOT EXISTS reason_code TEXT NOT NULL DEFAULT 'other'
  CHECK (reason_code IN ('discount', 'correction', 'not_rendered', 'bad_debt', 'extra_service', 'other'));

-- เวลาที่ใบถูกออกจริง (ร่าง → ออกแล้ว หรือรับเงินเข้าใบร่าง) — แยกใบยกเลิกที่เคยส่งลูกค้ากับใบร่างที่ไม่เคยออก
-- ใบเก่าเติมด้วย issue_date: ใบที่ออกแล้ว/ชำระแล้ว หรือใบยกเลิกที่มีเงิน ใบเสร็จ หรือ CN/DN ผูกอยู่
-- รันซ้ำทุก deploy ได้: ใบใหม่ได้ค่าตอนออกเสมอ ใบร่างที่ยกเลิกโดยไม่เคยออกไม่เข้าเงื่อนไข จึงยังว่างตามจริง
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS issued_at TEXT;
UPDATE invoices i SET issued_at = i.issue_date
WHERE i.issued_at IS NULL
  AND (i.status IN ('issued', 'paid')
       OR EXISTS (SELECT 1 FROM invoice_payments p WHERE p.invoice_id = i.invoice_id)
       OR EXISTS (SELECT 1 FROM receipts r WHERE r.invoice_id = i.invoice_id)
       OR EXISTS (SELECT 1 FROM invoice_adjustments a WHERE a.invoice_id = i.invoice_id));

-- ============================================================================
-- ใบค่าใช้จ่ายเพิ่มเติม (ดร.ธงชัย 4 พ.ย. 2569)
--
-- อุปกรณ์เสริม/หัตถการที่เพิ่มเข้าเคสหลังใบแพ็คเกจออกไปแล้ว ไม่ถูกยัดเข้าใบเดิม — แอดมินกดออกเป็นใบใหม่เอง
-- billing_kind = 'extra' : เก็บเต็มจำนวนเสมอ (ไม่ต้องเลือกวิธีเก็บเงิน) · ไม่ซิงก์ตามเคส · ไม่นับเป็น "ใบร่างของเคส"
-- อุปกรณ์แต่ละรายการถูกเก็บได้ครั้งเดียวทั้งเคส คิดจากคอลัมน์ addons ของทุกใบที่ยังไม่ยกเลิก (ดู unbilledAddons)
-- ============================================================================
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_billing_kind_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_billing_kind_check
  CHECK (billing_kind IN ('full', 'deposit', 'balance', 'extra'));

-- สิทธิ์รายตำแหน่งที่ตั้งจากหน้า "จัดการสิทธิ์" (lib/permissions.js) — ไม่มีแถว = ใช้ค่าตั้งต้นในโค้ด
-- Super Admin ไม่อยู่ในตารางนี้ (มีสิทธิ์ครบเสมอ)
CREATE TABLE IF NOT EXISTS role_permissions (
  position        TEXT PRIMARY KEY,
  permissions     TEXT[] NOT NULL,
  updated_by      TEXT,
  updated_by_name TEXT,
  updated_at      TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')
);

-- กันรายงานการดูแลซ้ำเมื่อเน็ตหลุดแล้วกดใหม่ (Codex ข้อ 6 · 8 พ.ย. 2569)
-- หนึ่งกะมีรายงานหลายใบได้โดยตั้งใจ จึงกันซ้ำที่ "รหัสคำขอ" ไม่ใช่ที่ visit_id
ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS request_id UUID;
CREATE UNIQUE INDEX IF NOT EXISTS uq_case_reports_request
  ON case_reports (request_id) WHERE request_id IS NOT NULL;

-- ============================================================================
-- แพ็กกายภาพเสริมในเคส Homecare (9 พ.ย. 2569)
--
-- ลูกค้า Homecare ซื้อแพ็กกายภาพเพิ่ม = เปิดเป็นเคสกายภาพอีกใบของผู้รับบริการคนเดียวกัน แล้วผูกกลับมาที่เคส Homecare
-- ไม่ยัดแพ็กลงเคสเดิม เพราะเคสหนึ่งใบถือได้บริการเดียว: ค่าบริการ/ราคา snapshot/ค่าจ้าง/ใบแจ้งหนี้ (service_key)
-- โควตาจำนวนครั้ง (นับกะทั้งเคส) เลข VN (กายภาพ 1 VN/นัด · Homecare 1 VN/เคส) และแบบบันทึกของพนักงาน ล้วนคิดต่อเคส
-- ไม่ใช้ renewed_from เพราะนั่นแปลว่า "ต่อเคสแล้ว" — เคส Homecare จะหลุดจากรายการใกล้ครบกำหนด/ปุ่มต่อเคสหายไป
--
-- addon_of = เคส Homecare ที่แพ็กนี้ซื้อเพิ่ม (ลบเคสแม่แล้วแพ็กยังอยู่ แค่หลุดจากการผูก)
-- ============================================================================
ALTER TABLE cases ADD COLUMN IF NOT EXISTS addon_of TEXT
  REFERENCES cases (case_id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS idx_cases_addon_of ON cases (addon_of) WHERE addon_of IS NOT NULL;

-- แพ็กเสริมที่ซื้อมาพร้อมเคส Homecare ตั้งแต่แรก: เก็บเงินรวมในใบแจ้งหนี้ของเคส Homecare (ดร.ธงชัย 9 พ.ย. 2569)
-- เคสกายภาพไม่มีใบของตัวเอง — ใบ Homecare ได้บรรทัด "กายภาพบำบัด" (addons kind 'physio' · ดู lib/addons.js)
-- มัดจำหักจากค่า Homecare: บรรทัดนี้ย้ายไปใบส่วนที่เหลือเต็มจำนวนเหมือนอุปกรณ์เสริม
ALTER TABLE cases ADD COLUMN IF NOT EXISTS bill_with_parent BOOLEAN NOT NULL DEFAULT FALSE;

-- addon_next = รอบใหม่ของเคส Homecare ที่แพ็กนี้ "จองย้ายไป" ตอนต่อเคส (ผู้ใช้เลือกวิธี A แบบจองย้าย · 10 พ.ย. 2569)
-- ย้ายจริง (addon_of = addon_next) เมื่อรอบใหม่เริ่ม: เช็คอินกะแรก / ถึงวันเริ่ม / รอบเก่าปิดหรือยกเลิก
-- — ต่อเคสล่วงหน้าแล้วแพ็กยังอยู่กับรอบที่ให้บริการจริงจนถึงวันเปลี่ยนรอบ (ดู promoteDueAddons ใน cases/addonLink.js)
ALTER TABLE cases ADD COLUMN IF NOT EXISTS addon_next TEXT
  REFERENCES cases (case_id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS idx_cases_addon_next ON cases (addon_next) WHERE addon_next IS NOT NULL;

-- ============================================================================
-- บันทึกการใช้งานระบบ (audit_logs · 16 พ.ย. 2569) — โครงสร้างอยู่ที่ AUDIT_DDL ใน server/src/lib/audit.js ที่เดียว
-- migrate.js รันต่อจากไฟล์นี้ และแอปสร้างเองตอนคำขอแรกถ้ายังไม่มี (เคยมีสำเนาสองที่ แก้ที่หนึ่งแล้วอีกที่ไม่ตาม)
-- ============================================================================

-- ============================================================================
-- หมวดหมู่ (categories · cat / sub cat · 16 พ.ย. 2569) + cancel_reason_id ของ cases / case_visits / invoices
-- โครงสร้างและหมวดตั้งต้นอยู่ที่ CATEGORY_DDL ใน server/src/categories/repo.js ที่เดียว (แบบเดียวกับ audit_logs)
-- ============================================================================
