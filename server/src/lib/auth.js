import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';
import { ApiError } from './errors.js';
import { sql } from '../db/index.js';
import { BACK_POSITIONS, PARTNER_POSITIONS } from '../employees/schema.js';
import { ensurePartnerSchema } from '../partners/schema.js';
import { permissionsFor, loadPermissions } from './permissions.js';

const SECRET = process.env.JWT_SECRET;
const TOKEN_TTL = '8h'; // ประมาณหนึ่งกะทำงาน — หมดกะแล้วต้อง login ใหม่
export const COOKIE_NAME = 'kin_session';

// ---------- สิทธิ์การเข้าถึง (คิดจาก "ตำแหน่ง" ไม่ใช่คอลัมน์ role) ----------
// ผู้จัดการ/HR/แอดมิน = admin (เห็น/แก้ได้ทุกอย่าง) · ตำแหน่งที่เหลือ = field (พนักงานภาคสนาม สิทธิ์จำกัด)
// ผูกกับตำแหน่งเพื่อไม่ต้องมาตั้ง role แยกทีละคน — เปลี่ยนตำแหน่งเป็นสามตำแหน่งนี้ก็ได้สิทธิ์ทันที
//
// ระวังคำว่า admin ที่ซ้ำกันสองความหมาย: 'admin' ในรายการนี้คือ "ตำแหน่งงาน" (คอลัมน์ position)
// ส่วน 'admin' ที่ roleForPosition คืนออกไปคือ "ระดับสิทธิ์" ซึ่งผู้จัดการกับ HR ก็ได้เหมือนกัน
// — เช็ค req.user.role === 'admin' กับ req.user.position === 'admin' จึงไม่ใช่คำถามเดียวกัน
// = พนักงานกลุ่ม back (ประกาศที่ employees/schema.js ที่เดียว คู่กับกลุ่ม front)
export const ADMIN_POSITIONS = BACK_POSITIONS;
// role 'admin' = ใช้หน้าจอหลังบ้าน (ไม่ใช่แอปพนักงานภาคสนาม) — เข้าหน้าไหนได้บ้างดูที่ permissions ด้านล่าง
// role 'partner' = หัวหน้าพาร์ทเนอร์ (partners/) — หน้าจอของตัวเอง ไม่ใช่หลังบ้าน KIN และไม่ใช่แอปภาคสนาม
export const roleForPosition = (position) =>
  (ADMIN_POSITIONS.includes(position) ? 'admin' : PARTNER_POSITIONS.includes(position) ? 'partner' : 'field');

/**
 * สิทธิ์ของพนักงานกลุ่ม back — ตั้งรายตำแหน่งได้จากหน้า "จัดการสิทธิ์" (ดู lib/permissions.js)
 * permissionsFor คืนทั้งรายเมนู/งาน (cases, payroll, see_pay, …) และ 3 หมวดเดิมที่คิดจากชุดนั้น
 *   office  = งานหลังบ้าน · billing = ใบแจ้งหนี้ · money = เรื่องเงิน
 * ด่านเดิมที่เช็คหมวดจึงทำงานต่อได้ตามเดิม · กลุ่ม front ไม่มีสิทธิ์หลังบ้านเลย ใช้แอปภาคสนาม (/api/my)
 */
export { permissionsFor, loadPermissions } from './permissions.js';
export const can = (position, permission) => permissionsFor(position).includes(permission);

/** เห็นค่าจ้างพนักงาน/ต้นทุน/กำไรได้ไหม — สิทธิ์ see_pay (ค่าตั้งต้น: ผู้จัดการ · Super Admin · การเงิน) */
export const canSeeStaffPay = (position) => can(position, 'see_pay');

/**
 * ลบตัวเลขต้นทุน/กำไรออกจากแถวก่อนส่งให้คนที่ไม่ใช่ผู้จัดการ
 *
 * ตัดที่ payload จริง ไม่ใช่ซ่อนด้วย CSS — ไม่งั้นเปิด DevTools แท็บ Network ก็เห็นครบ
 * ใช้ได้ทั้งเรท Homecare และแพ็คเกจกายภาพ เพราะสองที่ตั้งชื่อฟิลด์เหมือนกัน
 */
export function stripPayFields(row) {
  const { staff_pay, margin, staff_share, ...rest } = row;
  return rest;
}

if (!SECRET || SECRET.length < 32) {
  throw new Error('ไม่พบ JWT_SECRET ที่ยาวพอใน .env — สร้างด้วย `node -e "console.log(crypto.randomUUID()+crypto.randomUUID())"`');
}

export const hashPassword = (plain) => bcrypt.hash(plain, 10);

/* รหัสผ่านเริ่มต้นของพนักงานทุกคน (ดร.ธงชัย 2 พ.ย. 2569 "เอา one time password ออก ตั้งรหัสผ่านทุกคนเป็น 12345678")
   เดิมสุ่มรหัสชั่วคราวรายคนแล้วบังคับเปลี่ยนตอน login ครั้งแรก — ยกเลิกไป 2 พ.ย.
   ⚠ รู้กันทั้งบริษัท — 21 พ.ย. 2569 ผู้ใช้ขอให้บังคับเปลี่ยนอีกครั้ง: เข้าสู่ระบบด้วยรหัสนี้ (ทุกทาง) = ต้องตั้งรหัสใหม่ก่อนใช้งาน
   (ดู markDefaultPassword / requirePasswordChanged ด้านล่าง) */
export const DEFAULT_PASSWORD = '12345678';

/* ตัวอักษรของรหัสชั่วคราว — ตัด 0/O/1/I/l ออก เพราะรหัสนี้ถูกอ่านออกเสียง/จดใส่กระดาษส่งต่อกัน
   สลับตัวผิดแล้วจะกลายเป็น "เข้าไม่ได้" ที่หาสาเหตุไม่เจอ */
const TEMP_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';

/**
 * รหัสผ่านชั่วคราวของพนักงานใหม่ — สุ่มจาก CSPRNG ทุกครั้ง
 *
 * เดิมใช้ "รหัสพนักงานของตัวเอง" (EMP-0007) ซึ่งเดาได้ทันทีจากภายนอก: รหัสเรียงเลข
 * และโผล่อยู่ในทุกหน้าจอ/ทุกไฟล์ที่ส่งออก ใครก็ตามที่รู้อีเมลของพนักงานคนหนึ่ง
 * จึงลองเดาได้ในครั้งเดียวถ้าคนนั้นยังไม่ได้เปลี่ยนรหัส (ซึ่งเป็นสถานะปริยายของทุกคน)
 *
 * คืนค่าเป็น plain text ครั้งเดียวให้คนที่กดสร้างเอาไปส่งต่อ — ในฐานข้อมูลเก็บแต่ hash
 */
export function generateTempPassword(length = 12) {
  const bytes = randomBytes(length);
  let out = '';
  for (const b of bytes) out += TEMP_ALPHABET[b % TEMP_ALPHABET.length];
  return out;
}
export const verifyPassword = (plain, hash) => bcrypt.compare(plain, hash ?? '');

/* ---------- บังคับเปลี่ยนรหัสเริ่มต้น (ผู้ใช้ขอ 21 พ.ย. 2569) ----------
   ตรวจ "ครั้งเดียว" ต่อบัญชี ตอนเข้าสู่ระบบ (ทุกทาง: รหัสผ่าน · LINE · SSO · รหัสผูก LINE) — ผู้ใช้ขอให้ไม่ต้องเช็คทุกครั้ง
   uses_default_password:
     NULL  = ยังไม่เคยตรวจ → ตรวจตอนเข้าสู่ระบบครั้งถัดไป
     TRUE  = ยังเป็นรหัสเริ่มต้น → ทุกเส้นใน /api ตอบ 403 จนกว่าจะตั้งรหัสใหม่ (requirePasswordChanged) · ไม่ตรวจซ้ำ
     FALSE = ตั้งรหัสเองแล้ว (หรือตรวจแล้วไม่ใช่รหัสเริ่มต้น) → จบ ไม่ตรวจอีกเลย
   เซสชันที่ค้างอยู่ก่อนวันนี้โดนตอนเข้าสู่ระบบครั้งถัดไป
   คอลัมน์แยกจาก must_change_password (ของยุครหัสชั่วคราวรายคน ยังผูกกับการซ่อน/เปิดรหัสชั่วคราวให้ HR ดู) */
let defaultPwReady = null;
/* ตรวจ 23 พ.ย. 2569: ALTER ... ADD COLUMN IF NOT EXISTS ขอล็อก ACCESS EXCLUSIVE แม้คอลัมน์มีอยู่แล้ว
   อยู่ในด่าน requireAuth = ทุก instance ใหม่ต้องรอคิวล็อกก่อนตอบคำขอแรก (รายงานยาวๆ ถือตารางอยู่ → ทั้งแอปค้าง)
   จึงอ่าน catalog ก่อน (ไม่ล็อก) และแตะ DDL เฉพาะตอนที่ยังไม่มีจริง */
export const ensureDefaultPasswordColumn = () =>
  (defaultPwReady ??= (async () => {
    const col = await sql.one(`SELECT 1 AS ok FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'employees' AND column_name = 'uses_default_password'`);
    if (!col) await sql.run('ALTER TABLE employees ADD COLUMN IF NOT EXISTS uses_default_password BOOLEAN');
    await normalizeDefaultPasswordColumn();
  })().catch((err) => { defaultPwReady = null; throw err; }));

/**
 * แก้คอลัมน์รูปแบบเก่า (ตรวจ 21 พ.ย. 2569) — รุ่นแรกของฟีเจอร์ (ตอนยังตรวจทุกครั้ง) สร้างเป็น NOT NULL DEFAULT FALSE
 * ฐานที่เคยรันรุ่นนั้นจึงมีทุกแถวเป็น FALSE = "ตรวจแล้ว ไม่ใช่รหัสเริ่มต้น" → พอเปลี่ยนเป็นตรวจครั้งเดียว ไม่มีใครถูกบังคับเลย
 * แปลงครั้งเดียว: ปลด NOT NULL/DEFAULT แล้วล้าง FALSE เป็น NULL ให้ตรวจใหม่ตอนเข้าสู่ระบบครั้งถัดไป
 * ปลอดภัยกับคนที่เปลี่ยนรหัสไปแล้วจริง — ตรวจใหม่ก็ได้ FALSE กลับมา (เทียบ hash แล้วไม่ใช่รหัสเริ่มต้น)
 * แปลงแล้วคอลัมน์เป็น nullable — รอบต่อไปไม่เข้าเงื่อนไขอีก
 */
export async function normalizeDefaultPasswordColumn() {
  const col = await sql.one(
    `SELECT is_nullable FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'employees' AND column_name = 'uses_default_password'`,
  );
  if (col?.is_nullable !== 'NO') return false;
  await sql.run('ALTER TABLE employees ALTER COLUMN uses_default_password DROP DEFAULT');
  await sql.run('ALTER TABLE employees ALTER COLUMN uses_default_password DROP NOT NULL');
  await sql.run('UPDATE employees SET uses_default_password = NULL WHERE uses_default_password = FALSE');
  return true;
}

/**
 * ตรวจว่าบัญชีนี้ยังใช้รหัสเริ่มต้นไหม — เฉพาะบัญชีที่ยังไม่เคยตรวจ (NULL) · ตรวจแล้วคืนผลเดิมทันที ไม่แตะรหัส
 * plain = รหัสที่เพิ่งพิมพ์ตอน login (รู้ผลทันทีไม่ต้อง bcrypt) · ไม่ส่ง (เข้าทาง LINE/SSO) = เทียบ hash หนึ่งครั้ง
 * คืนค่าและเขียนลง employee ที่ส่งมาด้วย (toSession อ่านต่อ)
 */
export async function markDefaultPassword(employee, plain = null) {
  if (employee.uses_default_password === true || employee.uses_default_password === false) return employee.uses_default_password;
  const uses = plain != null
    ? plain === DEFAULT_PASSWORD
    : Boolean(employee.password_hash) && (await verifyPassword(DEFAULT_PASSWORD, employee.password_hash));
  await ensureDefaultPasswordColumn();
  await sql.run('UPDATE employees SET uses_default_password = :uses WHERE employee_id = :id AND uses_default_password IS NULL',
    { uses, id: employee.employee_id });
  employee.uses_default_password = uses;
  return uses;
}

/**
 * แอดมินรีเซ็ตรหัสผ่านให้ = กลับเป็นรหัสเริ่มต้น (ผู้ใช้ขอ 11 ธ.ค. 2569 — คนที่ไม่มีอีเมล/ไม่ผูก LINE แล้วลืมรหัส
 * เดิมไม่มีทางกลับเข้าได้เลย) · route ตรวจสิทธิ์/ตัวบัญชีก่อนเรียก
 *   uses_default_password = TRUE → เข้าได้ด้วย 12345678 แต่ทุกเส้นใน /api ถูกปิดจนกว่าจะตั้งรหัสใหม่ (requirePasswordChanged)
 *   password_changed_at = now() → เซสชันเดิมทุกใบถูกตัด (requireAuth เทียบกับ iat_ms)
 *   ล้างตัวนับรหัสผิดของบัญชีนี้ — คนที่ลองจนโดนล็อก 15 นาทีเข้าได้ทันที
 */
export async function resetToDefaultPassword(employeeId) {
  await ensureDefaultPasswordColumn();
  const updated = await sql.run(
    `UPDATE employees
        SET password_hash = :hash, uses_default_password = TRUE, must_change_password = FALSE,
            temp_password_encrypted = NULL, password_changed_at = :at
      WHERE employee_id = :id`,
    { hash: await hashPassword(DEFAULT_PASSWORD), id: employeeId, at: new Date() },
  );
  if (!updated) throw new ApiError(404, 'ไม่พบบัญชีนี้');
  await sql.run('DELETE FROM login_failures WHERE email_key = lower(:k)', { k: `emp:${employeeId}` }).catch(() => {});
}

export function signToken(employee) {
  return jwt.sign(
    // role ใน token เป็นแค่ข้อมูลประกอบ — การตัดสินสิทธิ์จริงเช็คตำแหน่งสดจาก DB (ดู requireAdmin)
    /* iat_ms = เวลาออก token ระดับมิลลิวินาที (iat มาตรฐานปัดเป็นวินาที) — ใช้เทียบกับ
       password_changed_at ใน requireAuth ให้ตัด token ที่ออกก่อนเปลี่ยนรหัสได้แม้อยู่ในวินาทีเดียวกัน */
    {
      sub: employee.employee_id,
      role: roleForPosition(employee.position),
      name: `${employee.first_name} ${employee.last_name}`,
      iat_ms: Date.now(),
      /* รหัสประจำใบของเซสชันนี้ — ใช้ตัดเฉพาะใบนี้ตอนกดออกจากระบบ (ดู revokeSession)
         ต้องเป็นรายใบ ไม่ใช่ตัดทุกใบของคนนั้น: พนักงานใช้ทั้งมือถือและคอม
         กดออกจากระบบที่เครื่องหนึ่งแล้วอีกเครื่องหลุดด้วยคือของเสีย ไม่ใช่ความปลอดภัย */
      jti: randomBytes(16).toString('hex'),
    },
    SECRET,
    { expiresIn: TOKEN_TTL },
  );
}

export const cookieOptions = {
  httpOnly: true, // JavaScript ในหน้าเว็บอ่านไม่ได้ — กัน token หลุดถ้าโดน XSS
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
  maxAge: 8 * 60 * 60 * 1000,
  path: '/',
};

/**
 * ตัวเลือกสำหรับ "ลบ" คุกกี้ — ต้องไม่มี maxAge
 * express เตือน deprecated ถ้าส่ง maxAge เข้า clearCookie (v5 จะเมินค่านี้ทิ้ง)
 * ที่เหลือต้องตรงกับตอนตั้งคุกกี้เป๊ะ ไม่งั้นเบราว์เซอร์จะไม่ถือว่าเป็นคุกกี้ใบเดียวกันแล้วลบไม่ออก
 */
export const { maxAge: _maxAge, ...clearCookieOptions } = cookieOptions;

/**
 * สถานะที่ใช้ระบบไม่ได้ — ตรวจทั้งตอน login และทุก request หลังจากนั้น
 * อยู่ที่นี่ไม่ใช่ที่ auth/routes.js เพราะ middleware ต้องใช้ตัวเดียวกัน ไม่งั้นสองที่หลุดจากกันได้
 */
export const BLOCKED_STATUSES = { resigned: 'บัญชีนี้ลาออกแล้ว', suspended: 'บัญชีนี้ถูกพักงานอยู่' };

/* พนักงานของพาร์ทเนอร์ (ไม่ใช่หัวหน้า) ไม่ต้องเข้าระบบแล้ว (ผู้ใช้ขอ 27 พ.ย. 2569) — ไม่มีเช็คอิน/ลงรายงานเอง
   หัวหน้าบริษัทเป็นคนลงรายงานพร้อมเวลาเริ่ม–จบแทน (partners/repo.js reportVisit) · บัญชียังอยู่เป็นรายชื่อให้หัวหน้าเลือก */
export const isPartnerStaff = (e) => Boolean(e?.partner_id) && !PARTNER_POSITIONS.includes(e.position);
export const PARTNER_STAFF_BLOCKED = 'บัญชีพนักงานพาร์ทเนอร์ไม่ต้องเข้าระบบ — หัวหน้าบริษัทเป็นคนลงรายงานแทน';

/**
 * ทุก request ที่ผ่าน middleware นี้ต้องมี session ที่ยังไม่หมดอายุ "และบัญชียังใช้งานได้อยู่"
 *
 * ไม่เชื่อ token อย่างเดียว เพราะ token อายุ 8 ชม. — พนักงานที่เพิ่งถูกกดลาออก/พักงาน
 * จะยังยิง API ได้ต่อไปอีกเกือบทั้งกะถ้าคุกกี้ยังอยู่ในเครื่อง (รวมถึงเช็คอิน–เช็คเอาท์)
 * เดิมมีแค่ /auth/me ที่ตรวจ ซึ่งกันได้แค่ตอนเปิดหน้าเว็บใหม่ ไม่ได้กันที่ API จริง
 *
 * ตำแหน่งที่อ่านมาถูกเก็บไว้ใน req.user ให้ requireAdmin กับสิทธิ์ย่อย (canSeeStaffPay) ใช้ต่อ
 * จึงเหลือ query เดียวต่อ request เท่าเดิม ไม่ใช่สองครั้ง
 */
export function requireAuth(req, res, next) {
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) return next(new ApiError(401, 'กรุณาเข้าสู่ระบบ'));

  let payload;
  try {
    payload = jwt.verify(token, SECRET);
  } catch {
    // token หมดอายุหรือถูกแก้ไข — ล้างคุกกี้ทิ้งเพื่อไม่ให้เบราว์เซอร์ส่งของเสียมาซ้ำๆ
    res.clearCookie(COOKIE_NAME, clearCookieOptions);
    return next(new ApiError(401, 'เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่'));
  }

  // สิทธิ์รายตำแหน่ง (แคช 15 วินาที) — ด่านถัดไปทุกตัวอ่านแบบ sync จากแคชนี้
  loadPermissions()
    .then(() => ensureDefaultPasswordColumn())
    .then(() => ensurePartnerSchema()) // employees.partner_id ถูกอ่านในคิวรีด้านล่าง
    .then(() => sql.one(
      /* เช็คใบที่ถูกตัดในคิวรีเดียวกับที่อ่านพนักงานอยู่แล้ว — ไม่เพิ่มรอบไปฐานข้อมูล
         ตารางต้องมีอยู่ก่อนเสมอ (ensureRevokedSessions ด้านล่าง ถูกเรียกตั้งแต่ตอนสร้างแอป)
         เพราะ Postgres ตรวจชื่อตารางตั้งแต่ตอนแปลคำสั่ง — to_regclass กันตรงนี้ไม่ได้ */
      `SELECT e.position, e.status, e.uses_default_password, e.partner_id,
              (SELECT p.status FROM partners p WHERE p.partner_id = e.partner_id) AS partner_status,
              EXTRACT(EPOCH FROM e.password_changed_at) AS password_changed_epoch,
              -- created_at เป็นข้อความเวลาไทย — แปลงเฉพาะที่รูปแบบถูก (ข้อมูลเพี้ยนแถวเดียวต้องไม่ทำให้ทุกคำขอพัง)
              CASE WHEN e.created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$'
                   THEN EXTRACT(EPOCH FROM (e.created_at::timestamp AT TIME ZONE 'Asia/Bangkok')) END AS created_epoch,
              EXISTS (SELECT 1 FROM revoked_sessions r WHERE r.jti = :jti) AS revoked
       FROM employees e WHERE e.employee_id = :id`,
      { id: payload.sub, jti: payload.jti ?? '' },
    ))
    .then((emp) => {
      /* เปลี่ยนรหัสผ่านแล้ว = เซสชันเก่าทุกตัวต้องตาย ไม่ใช่รอหมดอายุอีก 8 ชม.
         เหตุผลที่คนกดเปลี่ยนรหัสส่วนใหญ่คือ "สงสัยว่ามีคนอื่นเข้าถึงบัญชีอยู่" —
         ถ้าเซสชันของคนนั้นยังใช้ได้ต่อ การเปลี่ยนรหัสก็ไม่ได้แก้อะไรเลยในช่วงเวลาที่อันตรายที่สุด

         เทียบระดับมิลลิวินาทีด้วย iat_ms — เดิมเทียบ iat (วินาทีถ้วน) กับ floor(changedAt)
         token ของคนร้ายที่ออกในวินาทีเดียวกับการเปลี่ยนรหัสจึงรอดไปได้
         password_changed_at ถูกเขียนด้วยนาฬิกาฝั่งแอป (ดู auth/routes.js) ก่อนออก token ใบใหม่เสมอ
         ใบใหม่ของคนที่เพิ่งเปลี่ยนรหัสจึงได้ iat_ms >= changedAt และผ่าน ไม่โดนเด้งออก

         token รุ่นเก่าที่ไม่มี iat_ms (ออกก่อนอัปเดตนี้) — ถือว่าวินาทีเดียวกันคือ "ก่อน" ไว้ก่อน
         (ฝั่งปลอดภัย: อย่างแย่ที่สุดต้อง login ใหม่หนึ่งครั้ง) */
      const changedAt = emp?.password_changed_epoch;
      const changedMs = changedAt == null ? null : Math.round(Number(changedAt) * 1000);
      const stale =
        changedMs != null &&
        (typeof payload.iat_ms === 'number'
          ? payload.iat_ms < changedMs
          : payload.iat != null && payload.iat < Math.ceil(changedMs / 1000));
      if (stale) {
        res.clearCookie(COOKIE_NAME, clearCookieOptions);
        return next(new ApiError(401, 'รหัสผ่านถูกเปลี่ยนแล้ว กรุณาเข้าสู่ระบบใหม่'));
      }

      /* token ออกก่อนบัญชีนี้ถูกสร้าง = เป็นของคนเก่าที่เคยใช้รหัสพนักงานนี้ (ลบบัญชี/เปลี่ยนรหัสแล้วรหัสว่าง
         แล้วพนักงานใหม่ได้รหัสเดิม) — token ผูกกับรหัสพนักงานอย่างเดียว ถ้าไม่ตัดตรงนี้ คุกกี้ที่ยังไม่หมดอายุ
         ของคนเก่าจะเข้าเป็นบัญชีของคนใหม่ได้ (ตรวจ 13 พ.ย. 2569) · created_at ละเอียดระดับวินาที
         จึงเทียบกับวินาทีที่ปัดลงแล้ว — token ของบัญชีใหม่ที่ออกในวินาทีเดียวกับที่สร้างยังผ่าน */
      const createdMs = emp?.created_epoch == null ? null : Math.round(Number(emp.created_epoch) * 1000);
      const issuedMs = typeof payload.iat_ms === 'number' ? payload.iat_ms : payload.iat != null ? payload.iat * 1000 + 999 : null;
      if (createdMs != null && issuedMs != null && issuedMs < createdMs) {
        res.clearCookie(COOKIE_NAME, clearCookieOptions);
        return next(new ApiError(401, 'เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่'));
      }

      /* ใบนี้ถูกกดออกจากระบบไปแล้ว — คุกกี้ถูกล้างที่เบราว์เซอร์ก็จริง แต่ใครที่คัดลอก token
         เก็บไว้ก่อนหน้ายังใช้ได้จนครบ 8 ชม. ถ้าไม่ตัดฝั่งเซิร์ฟเวอร์ด้วย (ตรวจรอบ 20) */
      if (emp?.revoked) {
        res.clearCookie(COOKIE_NAME, clearCookieOptions);
        return next(new ApiError(401, 'เซสชันนี้ถูกออกจากระบบแล้ว กรุณาเข้าสู่ระบบใหม่'));
      }

      if (!emp || BLOCKED_STATUSES[emp.status]) {
        res.clearCookie(COOKIE_NAME, clearCookieOptions);
        return next(new ApiError(401, emp ? `${BLOCKED_STATUSES[emp.status]} — ติดต่อผู้ดูแลระบบ` : 'บัญชีนี้ใช้งานไม่ได้แล้ว'));
      }
      /* บริษัทพาร์ทเนอร์ที่ KIN ปิดใช้งาน = ทุกบัญชีของบริษัทใช้ระบบไม่ได้ (ตรวจ 23 พ.ย. 2569 — เดิมกันแค่หน้าหัวหน้า
         พนักงานยังเปิดเคส/ประวัติการรักษา/เช็คอินได้) */
      if (emp.partner_id && emp.partner_status !== 'active') {
        res.clearCookie(COOKIE_NAME, clearCookieOptions);
        return next(new ApiError(401, 'บริษัทพาร์ทเนอร์ของคุณปิดใช้งานอยู่ — ติดต่อ KIN'));
      }
      // เซสชันเก่าของพนักงานพาร์ทเนอร์ (ก่อนปิดการเข้าระบบ) ใช้ต่อไม่ได้
      if (isPartnerStaff(emp)) {
        res.clearCookie(COOKIE_NAME, clearCookieOptions);
        return next(new ApiError(401, PARTNER_STAFF_BLOCKED));
      }

      req.user = {
        employee_id: payload.sub,
        name: payload.name,
        // ตำแหน่ง/สิทธิ์อ่านสดจาก DB ไม่ใช่จาก token — เลื่อนหรือลดตำแหน่งแล้วมีผลทันที
        position: emp.position,
        role: roleForPosition(emp.position),
        // ยังใช้รหัสเริ่มต้น (ตรวจตอนเข้าสู่ระบบ — markDefaultPassword) → requirePasswordChanged ปิดทุกเส้นจนกว่าจะเปลี่ยน
        must_change_password: emp.uses_default_password === true,
        /* พาร์ทเนอร์ (partners/) — หัวหน้าพาร์ทเนอร์เห็นเฉพาะของบริษัทนี้ · พนักงานพาร์ทเนอร์เห็นเคสแคบกว่าพนักงาน KIN
           อ่านสดจาก DB เหมือนตำแหน่ง ไม่เชื่อ token */
        partner_id: emp.partner_id ?? null,
      };
      next();
    })
    .catch(next);
}

/**
 * employee_id ของเซสชันที่ติดมากับคำขอ ถ้ามีและยังไม่หมดอายุ — ไม่โยน error ไม่แตะ DB ไม่ล้างคุกกี้
 *
 * ใช้กับเส้นที่ "ไม่ต้องล็อกอินก็เรียกได้ แต่ต้องรู้ว่าเป็นเบราว์เซอร์เดิมหรือเปล่า"
 * ตอนนี้มีที่เดียวคือ GET /api/auth/line (ตั๋วใช้ครั้งเดียว แต่กดย้อนกลับ/โหลดซ้ำจากเครื่องเดิมต้องไม่พัง)
 * ไม่ใช้แทน requireAuth เด็ดขาด — ตัวนี้เชื่อ token อย่างเดียว ไม่ได้เช็คว่าบัญชีถูกปิดหรือเปลี่ยนรหัสไปแล้ว
 */
export function sessionEmployeeId(req) {
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) return null;
  try {
    return jwt.verify(token, SECRET).sub ?? null;
  } catch {
    return null;
  }
}

/**
 * ด่านตามหมวดสิทธิ์ — วางต่อจาก requireAuth เสมอ (ต้องมี req.user ก่อน)
 * ตำแหน่งถูกอ่านสดมาแล้วใน requireAuth จึงไม่ต้อง query ซ้ำ และลดสิทธิ์ระหว่าง session ได้ทันที
 */
export const requirePermission = (permission, message) => (req, res, next) => {
  if (!req.user) return next(new ApiError(401, 'กรุณาเข้าสู่ระบบ'));
  if (!can(req.user.position, permission)) {
    return next(new ApiError(403, message ?? 'บัญชีของคุณไม่มีสิทธิ์เข้าถึงส่วนนี้'));
  }
  next();
};

/** งานหลังบ้าน (เคส/ลูกค้า/ผู้รับบริการ/พนักงาน/แพ็คเกจ/ประเมิน) — ผู้จัดการ · HR · Admin HC */
export const requireAdmin = requirePermission('office', 'บัญชีของคุณไม่มีสิทธิ์เข้าถึงงานหลังบ้านส่วนนี้');

/** ใบแจ้งหนี้ — ผู้จัดการ · HR · Admin HC · การเงิน */
export const requireBilling = requirePermission('billing', 'บัญชีของคุณไม่มีสิทธิ์เข้าถึงใบแจ้งหนี้');

/** ใช้หน้าจอหลังบ้านได้ (มีสิทธิ์อย่างน้อยหนึ่งหมวด) — ใช้กับของรวมอย่างกระดิ่งแจ้งเตือน */
export function requireBackOffice(req, res, next) {
  if (!req.user) return next(new ApiError(401, 'กรุณาเข้าสู่ระบบ'));
  if (permissionsFor(req.user.position).length === 0) {
    return next(new ApiError(403, 'บัญชีของคุณยังไม่ได้กำหนดสิทธิ์การใช้งาน'));
  }
  next();
}

/**
 * บัญชีที่ยังใช้รหัสผ่านชั่วคราวอยู่ ทำอะไรในระบบไม่ได้จนกว่าจะตั้งรหัสของตัวเอง
 *
 * เดิมบังคับที่หน้าเว็บอย่างเดียว (must_change_password ถูกส่งไปกับ /auth/me แล้วให้หน้าเว็บเด้งเอง)
 * ซึ่งกันได้เฉพาะคนที่ใช้ผ่านหน้าเว็บ — ยิง API ตรงด้วยคุกกี้เดียวกันก็ข้ามด่านไปได้ทั้งหมด
 * และรหัสชั่วคราวคือรหัสที่ผู้ออกให้ (HR/ผู้จัดการ) รู้ด้วย จึงไม่ควรใช้ทำอะไรได้นอกจากตั้งรหัสใหม่
 */
export function requirePasswordChanged(req, res, next) {
  if (!req.user) return next(new ApiError(401, 'กรุณาเข้าสู่ระบบ'));
  /* เปิดใช้อีกครั้ง 21 พ.ย. 2569 — บัญชีที่ยังใช้รหัสเริ่มต้น (12345678 รู้กันทั้งบริษัท) ทำอะไรไม่ได้จนกว่าจะตั้งรหัสใหม่
     หน้าเว็บเห็น must_change_password แล้วขึ้นหน้าตั้งรหัส (App.jsx ForcePasswordChange) · ด่านนี้กันคนยิง API ตรง
     /api/auth/* ไม่ผ่านด่านนี้ — เปลี่ยนรหัส/ออกจากระบบ/ผูก LINE ยังทำได้ */
  if (req.user.must_change_password) {
    return next(new ApiError(403, 'บัญชีนี้ยังใช้รหัสผ่านเริ่มต้น กรุณาตั้งรหัสผ่านใหม่ก่อนใช้งาน'));
  }
  next();
}

/**
 * หมวด money — ข้อมูลเงินที่ไม่ใช่เรื่องของทุกคนในทีม:
 * ค่าจ้าง/กำไร, คำสั่งที่ทำให้เงินออกจากบริษัท, และรายได้รวมของบริษัท (ผู้จัดการ · การเงิน)
 * ชื่อเดิมคงไว้เพราะถูกเรียกหลายที่ — ความหมายคือ "มีสิทธิ์เรื่องเงิน" ไม่ใช่ตำแหน่งผู้จัดการ
 */
/**
 * หัวหน้าพาร์ทเนอร์ (partners/routes.js) — ต้องเป็นตำแหน่ง partner_lead และผูกกับบริษัทอยู่
 * ทุกเส้นใต้ /api/partner กรองด้วย req.user.partner_id เสมอ (บริษัท A มองไม่เห็นของบริษัท B)
 */
export function requirePartnerLead(req, res, next) {
  if (!req.user) return next(new ApiError(401, 'กรุณาเข้าสู่ระบบ'));
  if (!PARTNER_POSITIONS.includes(req.user.position) || !req.user.partner_id) {
    return next(new ApiError(403, 'หน้านี้สำหรับหัวหน้าพาร์ทเนอร์เท่านั้น'));
  }
  next();
}

export const requireManager = requirePermission('money', 'เฉพาะผู้จัดการหรือฝ่ายการเงินเท่านั้นที่เข้าถึงข้อมูลส่วนนี้ได้');

/**
 * เส้นของ /api/cases ที่หน้าค่าตอบแทนพนักงานต้องใช้ — การเงินไม่มีสิทธิ์ office แต่ต้องอนุมัติกะ
 * ปล่อยค่าจ้าง และดูสรุปได้ จึงเปิดเฉพาะเส้นเหล่านี้ให้หมวด money (เส้นอื่นของเคสยังต้องเป็น office)
 * ตัวเส้นเองยังมีด่านเงินของตัวเองซ้ำอีกชั้น (ensureCanPay / requireManager)
 */
const MONEY_CASE_ROUTES = [
  /^\/assignable-employees$/,
  // exceptions = แถว "ยืนยันครบแล้ว แต่ยังมีกะขาด/ค้างเช็คเอาท์อีก n" บนหน้า /payroll
  // เดิมไม่อยู่ในชุดนี้ ฝ่ายการเงินจึงได้ 403 แล้วหน้าจอกลืนทิ้งเงียบ ๆ เห็นแค่ "ยืนยันครบแล้ว"
  // ซึ่งเป็นภาพที่ชวนให้ปิดรอบจ่ายทั้งที่ยังมีกะค้าง (ตรวจรอบ 9)
  /^\/attendance\/(pending|decide|report|exceptions)$/,
  /^\/[^/]+\/pay(\/[^/]+)?$/,
  /^\/[^/]+\/approve-pay$/,
];
export function requireCaseAccess(req, res, next) {
  if (!req.user) return next(new ApiError(401, 'กรุณาเข้าสู่ระบบ'));
  if (can(req.user.position, 'office')) return next();
  if (can(req.user.position, 'payroll') && MONEY_CASE_ROUTES.some((re) => re.test(req.path))) return next();
  return next(new ApiError(403, 'บัญชีของคุณไม่มีสิทธิ์เข้าถึงข้อมูลเคส'));
}

/* ---------- ตัดเซสชันรายใบตอนกดออกจากระบบ (ตรวจรอบ 20) ----------
 *
 * token เป็นแบบที่เซิร์ฟเวอร์ไม่ได้เก็บสถานะ ล้างคุกกี้จึงหยุดได้แค่เบราว์เซอร์ตัวนั้น
 * ใครที่คัดลอก token ไว้ (ดูจาก DevTools · ล็อกของ proxy · เครื่องที่ยืมคนอื่นใช้)
 * ยังเรียก API ได้ต่อจนครบ 8 ชั่วโมง — คนที่กด "ออกจากระบบ" เพราะกลัวว่ามีคนอื่นเข้าถึงบัญชีอยู่
 * จึงไม่ได้อะไรเลยจากการกดในช่วงเวลาที่อันตรายที่สุด (เหตุผลเดียวกับที่เปลี่ยนรหัสแล้วตัดเซสชันเก่า)
 *
 * เก็บเฉพาะ "ใบที่ถูกตัด" ไม่ใช่ทุกใบที่ยังใช้ได้ — แถวมีอายุเท่าที่ token เหลือ (≤8 ชม.)
 * ตารางจึงเล็กเสมอ และกวาดของหมดอายุทิ้งตอนเขียนแถวใหม่ ไม่ต้องมีงานตั้งเวลาเพิ่ม
 */
let revokedReady = null;
export const ensureRevokedSessions = () =>
  (revokedReady ??= sql
    .run(`CREATE TABLE IF NOT EXISTS revoked_sessions (
      jti        TEXT PRIMARY KEY,
      expires_at TIMESTAMPTZ NOT NULL
    )`)
    .catch((err) => { revokedReady = null; throw err; }));

/** ตัดเซสชันของ token ใบที่ส่งมา — เรียกตอน logout · ไม่มี jti (token รุ่นเก่า) = ไม่มีอะไรให้ตัด */
export async function revokeSession(token) {
  if (!token) return false;
  let payload;
  try {
    payload = jwt.verify(token, SECRET);
  } catch {
    return false; // ใบเสีย/หมดอายุแล้ว ไม่ต้องจด
  }
  if (!payload?.jti) return false;

  await ensureRevokedSessions();
  await sql.run(
    `INSERT INTO revoked_sessions (jti, expires_at)
     VALUES (:jti, to_timestamp(:exp)) ON CONFLICT (jti) DO NOTHING`,
    { jti: payload.jti, exp: payload.exp ?? Math.floor(Date.now() / 1000) + 8 * 3600 },
  );
  await sql.run('DELETE FROM revoked_sessions WHERE expires_at < now()').catch(() => {});
  return true;
}
