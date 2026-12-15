/** โยนตอนเซสชันหมดอายุ/ยังไม่ login — หน้าเว็บใช้แยกว่าควรเด้งไปหน้า login ไหม */
export class UnauthorizedError extends Error {}

/**
 * ตัวรับแจ้งว่าเซสชันใช้ไม่ได้แล้ว — AuthProvider ลงทะเบียนไว้ตอนแอปเริ่มทำงาน
 *
 * ต้องแจ้งจากจุดนี้จุดเดียว เพราะไม่มีทางรู้ล่วงหน้าว่าคนใช้จะค้างอยู่หน้าไหนตอนเซสชันหมดอายุ
 * ปล่อยให้แต่ละหน้าดักเอง = ต้องไปแก้ทุกหน้า แล้วหน้าที่เขียนเพิ่มทีหลังจะตกหล่นเสมอ
 * ซึ่งเป็นสิ่งที่เกิดขึ้นมาแล้ว: เคยมีตัวช่วยให้หน้าเรียกใช้ แต่ไม่มีหน้าไหนเรียกเลยสักหน้า
 * ทิ้งแท็บไว้ข้ามคืนแล้วกลับมากด จึงได้แถบแดง "เซสชันหมดอายุ" ค้างอยู่ ทุกปุ่มพัง
 * และไม่มีอะไรพาไปหน้า login — ต้องพิมพ์ URL เอง
 */
let onUnauthorized = null;
export const setUnauthorizedHandler = (fn) => {
  onUnauthorized = fn;
};

/**
 * เลิกรอเมื่อไร — fetch ไม่มีเวลาหมดอายุในตัว ถ้าไม่กำหนดเองมันรอได้ไม่จำกัด
 *
 * 30 วินาที: รูปที่ย่อแล้วอยู่ราว 100–300 KB (ดู lib/image.js) ต่อให้อยู่บน 3G ในอาคาร
 * ก็ยังส่งจบทัน แต่ไม่ปล่อยให้ค้างจนคนเลิกรอไปเอง
 */
const TIMEOUT_MS = 30_000;

/** GET ที่กำลังรอคำตอบอยู่ — path → promise ของ { res, text } (ดูใน request) */
const inflight = new Map();

/* GET ที่ผู้เรียก "ขอเก็บไว้" (keep: ms) — path → { until, p } · ตรวจความเร็ว 24 พ.ย. 2569
   ต่างจาก inflight ที่แชร์ได้เฉพาะตอนยิงพร้อมกัน: อันนี้ใช้คำตอบซ้ำได้อีกช่วงสั้นๆ หลังตอบแล้ว
   เช่นเปิด popup เคส ตัวหน้าต่างยิงข้อมูลญาติ/รายงานล่วงหน้า ส่วนย่อยที่โผล่ทีหลังมาหยิบคำตอบเดียวกันไปใช้
   เฉพาะเส้นที่ผู้เรียกขอเท่านั้น (opt-in) — เส้นอื่นทุกเส้นยิงใหม่เสมอเหมือนเดิม
   มีการเขียนข้อมูลใดๆ จากเครื่องนี้ (POST/PATCH/PUT/DELETE) = ล้างทิ้งทั้งหมดทันที กดบันทึกแล้วเห็นของใหม่เสมอ
   keptGen นับรอบการล้าง — GET ที่ยิงก่อนการเขียนแต่ตอบหลังจากนั้น ห้ามถูกเก็บ (อาจเป็นข้อมูลก่อนเขียน) */
const kept = new Map();
let keptGen = 0;
const dropKept = () => {
  kept.clear();
  keptGen += 1;
};

/**
 * empty = true บอกว่า "เรียกอันนี้แล้วไม่มีอะไรให้คืนกลับมาก็ถูกแล้ว"
 * DELETE เป็นแบบนั้นโดยธรรมชาติอยู่แล้ว จึงไม่ต้องประกาศ (ดูเงื่อนไข 204 ด้านล่าง)
 * keep = มิลลิวินาทีที่ให้คำขอ GET ถัดไปของเส้นเดียวกันใช้คำตอบนี้ซ้ำได้ (ดู kept ข้างบน)
 * silent = 401 ไม่ต้องแจ้งว่าเซสชันหลุด — ใช้กับคำขอที่ยิงล่วงหน้าก่อนรู้ว่า login อยู่ไหม (lib/prefetch.js)
 */
async function request(path, { empty = false, credentialCheck = false, keep = 0, silent = false, ...options } = {}) {
  /* พนักงานภาคสนามใช้งานจากมือถือ ซึ่งเข้าจุดอับสัญญาณ/ลิฟต์/ชั้นใต้ดินเป็นเรื่องปกติ
     ในจุดอับ request จะออกไปแล้วเงียบหายไปเลย ไม่ตอบและไม่ error
     ผลคือปุ่มค้างอยู่ที่ "กำลังบันทึก…" และ disabled ตลอดกาล กดซ้ำก็ไม่ได้
     ไม่มีอะไรบอกว่าเกิดอะไรขึ้น และข้อมูลก็ไม่ได้ถูกบันทึกจริง
     — นี่คือที่มาของอาการ "กดปุ่มไม่ติด / กดบันทึกแล้วไม่ save" ที่เจอหน้างาน */
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let res;
  let text;
  try {
    const fetchOnce = async () => {
      const r = await fetch(`/api${path}`, {
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include', // ส่งคุกกี้ session ไปด้วยทุก request
        ...options,
        body: options.body ? JSON.stringify(options.body) : undefined,
        // อยู่หลัง spread — เวลาหมดอายุเป็นสิ่งที่ผู้เรียกเขียนทับไม่ได้
        signal: controller.signal,
      });
      return { res: r, text: r.status === 204 ? '' : await r.text() };
    };

    /* GET เส้นเดียวกันที่ยิงพร้อมกัน (ยังไม่มีตัวไหนตอบกลับ) = ใช้คำขอเดียวร่วมกัน (optimize 6 พ.ย. 2569)
       เช่นเปิดหน้าต่างเคส: ตัวหน้าต่างกับแท็บครั้งที่ให้บริการต่างดึงรายชื่อพนักงานพร้อมกัน — เดิมยิงสองรอบ
       แชร์แค่ "ข้อความดิบ" ทุกคน JSON.parse ของตัวเอง ได้ object แยกกัน แก้ของใครของมันไม่กระทบกัน
       ไม่ใช่ cache: ตอบกลับแล้วลบทิ้งทันที คำขอถัดไปยิงใหม่เสมอ ข้อมูลไม่ค้างเก่า */
    let pending;
    if (!options.method || options.method === 'GET') {
      const saved = kept.get(path);
      if (saved && saved.until > Date.now()) {
        pending = saved.p;
      } else {
        if (saved) kept.delete(path);
        pending = inflight.get(path);
        if (!pending) {
          const mine = fetchOnce();
          pending = mine;
          inflight.set(path, mine);
          // ลบเฉพาะถ้ายังเป็นตัวเดิม — ระหว่างรออาจถูกล้างแล้วมีคำขอใหม่มาแทนที่ไปแล้ว
          const done = () => inflight.get(path) === mine && inflight.delete(path);
          mine.then(done, done);
        }
      }
      if (keep > 0) {
        const p = pending;
        const gen = keptGen;
        // เก็บเฉพาะคำตอบที่สำเร็จ และไม่มีการเขียนข้อมูลเกิดขึ้นระหว่างรอ
        p.then(({ res: r }) => {
          if (r.ok && gen === keptGen) kept.set(path, { until: Date.now() + keep, p });
        }, () => {});
      }
    } else {
      /* มีการเขียนข้อมูล = GET ที่ค้างอยู่อาจเป็นข้อมูลก่อนเขียน ห้ามให้คำขอใหม่ไปเกาะ
         ล้างทั้งตอนเริ่มและตอนเขียนเสร็จ (GET ที่ยิงระหว่างเขียนก็ยังเป็นของเก่าได้) */
      inflight.clear();
      dropKept();
      pending = fetchOnce();
      const after = () => { inflight.clear(); dropKept(); };
      pending.then(after, after);
    }
    ({ res, text } = await pending);

    /* 204 = ไม่มีเนื้อหาให้คืน ซึ่งถูกต้องสำหรับ DELETE และ logout
       แต่ถ้ามาจาก POST/PATCH ที่ผู้เรียกรอ object กลับไปใช้ต่อ (เช่น เอา id ของที่เพิ่งสร้างไปเปิดหน้าถัดไป)
       การคืน null เงียบๆ จะไปพังที่จุดใช้งานแทน ด้วยข้อความอย่าง
       "Cannot read properties of null (reading 'customer_id')" ซึ่งคนหน้างานอ่านไม่รู้เรื่อง
       ให้ล้มตรงนี้พร้อมข้อความไทยดีกว่า — ล้มใกล้ต้นเหตุและบอกได้ว่าเกิดอะไรขึ้น */
    if (res.status === 204) {
      if (empty || options.method === 'DELETE') return null;
      throw new Error('เซิร์ฟเวอร์ตอบกลับไม่สมบูรณ์ — กรุณาลองใหม่อีกครั้ง');
    }

    // body อ่านเป็นข้อความใน fetchOnce แล้วค่อย parse ด้านล่าง — บาง response ตอบ body ว่าง (เช่น server หลุดกลางคัน
    // หรือ proxy ตัดการเชื่อมต่อ) ถ้าเรียก res.json() ตรงๆ จะพังด้วยข้อความที่ผู้ใช้อ่านไม่รู้เรื่อง
    // อ่าน body ให้จบในนั้นด้วย จะได้ยังอยู่ในความคุ้มครองของ timeout (ตัว body เองก็ค้างได้)
  } catch (err) {
    /* ข้อความดิบของเบราว์เซอร์เป็นภาษาอังกฤษและไม่เหมือนกันสักตัว
       — Chrome: "Failed to fetch" · Safari บน iPhone: "Load failed" · Firefox: "NetworkError…"
       คนใช้งานอ่านแล้วแยกไม่ออกว่าเป็นที่สัญญาณตัวเองหรือระบบพัง และไม่รู้ว่าต้องทำอะไรต่อ
       ต้องบอกด้วยว่าข้อมูลที่กรอกไว้ยังอยู่ ไม่งั้นคนจะไม่กล้ากดซ้ำเพราะกลัวบันทึกซ้ำซ้อน */
    if (err.name === 'AbortError') {
      throw new Error('เชื่อมต่อนานเกินไป — สัญญาณอาจอ่อน ลองกดใหม่อีกครั้ง (ข้อมูลที่กรอกไว้ยังอยู่ครบ)');
    }
    // fetch โยน TypeError เมื่อต่อไม่ติดจริงๆ เท่านั้น
    if (err instanceof TypeError) {
      throw new Error('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ — ตรวจสอบสัญญาณอินเทอร์เน็ตแล้วลองใหม่ (ข้อมูลที่กรอกไว้ยังอยู่ครบ)');
    }
    /* ที่เหลือคือ error ที่เราโยนเองในบล็อกนี้ (เช่น 204 ที่ไม่ควรว่าง) — ต้องปล่อยผ่านไปตามเดิม
       ถ้าเหมารวมว่าเป็นปัญหาเน็ตทั้งหมด ข้อความจะเพี้ยนเป็น "ตรวจสอบสัญญาณอินเทอร์เน็ต"
       ทั้งที่ต่อติดดีอยู่ แล้วคนจะไล่ผิดทาง (ดักไว้ตรงนี้เพราะโค้ดที่เติมทีหลังก็จะเจอกับดักเดิม) */
    throw err;
  } finally {
    // ยกเลิกตัวนับทุกทาง ไม่งั้น request ที่จบเร็วจะทิ้ง timer ค้างไว้เต็มไปหมด
    clearTimeout(timer);
  }

  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      /* ตอบกลับมาแต่ไม่ใช่ JSON — มักเป็นหน้า HTML ของ proxy/gateway (502/504)
         หรือหน้าล็อกอินของไวไฟสาธารณะที่ดักไว้กลางทาง ซึ่งเจอบ่อยเวลาออกไปทำงานนอกสถานที่
         ปล่อยให้ JSON.parse พังเองจะได้ข้อความแบบ "Unexpected token '<'" ที่ไม่ช่วยอะไรเลย */
      throw new Error(
        res.ok
          ? 'เซิร์ฟเวอร์ตอบกลับมาไม่ถูกรูปแบบ — กรุณาลองใหม่อีกครั้ง'
          : `เชื่อมต่อไม่สำเร็จ (HTTP ${res.status}) — ถ้ากำลังใช้ไวไฟสาธารณะ ให้เข้าสู่ระบบไวไฟให้เรียบร้อยก่อนแล้วลองใหม่`,
      );
    }
  }

  if (!res.ok) {
    if (res.status === 401) {
      const err = new UnauthorizedError(data?.error ?? 'กรุณาเข้าสู่ระบบ');
      /* ส่งข้อความของ server ต่อไปให้หน้า login แสดง — มันบอกได้ตรงกว่าที่เราจะเขียนเอง
         ("เซสชันหมดอายุ" / "บัญชีนี้ใช้งานไม่ได้แล้ว" เป็นคนละเรื่องที่ต้องทำคนละอย่าง)
         credentialCheck = การตรวจรหัสผ่านตอน login ซึ่ง 401 แปลว่า "กรอกผิด" ไม่ใช่ "เซสชันหลุด"
         เหมารวมจะกลายเป็นกรอกรหัสผิดแล้วโดนล้างเซสชันทิ้ง แล้วข้อความบอกผิดเรื่อง */
      if (!credentialCheck && !silent) onUnauthorized?.(err.message);
      throw err;
    }

    // รวม error ของแต่ละ field จาก zod ให้เป็นข้อความเดียวที่อ่านรู้เรื่อง
    /* details มีสองแบบ: รายช่องจาก zod (array) หรือข้อมูลประกอบของ 409 (object เช่น existing_invoice_id)
       เรียก .map กับ object ตรงๆ จะโยน TypeError ทับข้อความจริงของ server จนหน้าเว็บอ่านไม่ออก */
    const fieldList = Array.isArray(data?.details) ? data.details : null;
    const fields = fieldList?.map((d) => `${d.field}: ${d.message}`).join('\n');
    const head = fields ? `${data.error}\n${fields}` : (data?.error ?? `เรียก API ไม่สำเร็จ (HTTP ${res.status})`);
    /* technical = ตัวจริงของ error ฝั่ง server (ส่งมาเฉพาะกรณี 500 ที่ไม่รู้จัก)
       ต่อท้ายให้เห็นบนหน้าจอเลย คนหน้างานจะได้ก๊อป/แคปส่งต่อได้โดยไม่ต้องไปเปิด log ของ server */
    const error = new Error(data?.technical ? `${head}\n${data.technical}` : head);

    // แนบรายละเอียดรายช่องไว้ด้วย ให้ฟอร์มเอาไปแปะข้อความใต้ช่องที่ผิดได้ตรงจุด
    // (ยังคงข้อความรวมไว้เหมือนเดิม — หน้าที่ยังไม่ได้ใช้ fields จะไม่เปลี่ยนพฤติกรรม)
    // รหัสสถานะติดไปด้วย — หน้าที่ต้องแยก "ขอยืนยัน (409)" ออกจาก error จริง จะได้ไม่ต้องเดาจากข้อความ
    error.status = res.status;
    if (fieldList) error.fields = fieldList;
    else if (data?.details) error.details = data.details;
    throw error;
  }

  if (!data) throw new Error('เซิร์ฟเวอร์ตอบกลับไม่สมบูรณ์ — กรุณาลองใหม่อีกครั้ง');
  return data;
}

/** public upload ใช้ multipart เพื่อให้รูป 8 MB ไม่พองเป็น base64 จนชนเพดาน JSON */
async function uploadPublicImage(path, file) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const form = new FormData();
    form.append('file', file, file.name);
    const res = await fetch(`/api${path}`, {
      method: 'POST',
      body: form,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error ?? `แนบสลิปไม่สำเร็จ (HTTP ${res.status})`);
    return data;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('อัปโหลดนานเกินไป กรุณาตรวจสัญญาณแล้วลองใหม่ค่ะ');
    if (err instanceof TypeError) throw new Error('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ กรุณาตรวจสัญญาณแล้วลองใหม่ค่ะ');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * ยิง GET ล่วงหน้าแล้วเก็บคำตอบไว้ให้ผู้ใช้จริงมาหยิบ (keep ms) — ไม่โยน error และ 401 ไม่ทำให้เด้งออก
 * ผู้ใช้จริงยิงเส้นเดียวกันทีหลัง = ได้คำตอบนี้ทันที (หรือเกาะคำขอที่ยังวิ่งอยู่) · ใช้ใน lib/prefetch.js
 */
export const prefetchGet = (path, keep = 10_000) => request(path, { keep, silent: true }).catch(() => {});

export const api = {
  login: (email, password) =>
    request('/auth/login', { method: 'POST', credentialCheck: true, body: { email, password } }),
  // POST เดียวในระบบที่ตอบ 204 อย่างถูกต้อง (ล้างคุกกี้แล้วจบ ไม่มีอะไรให้คืน)
  logout: () => request('/auth/logout', { method: 'POST', empty: true }),
  me: () => request('/auth/me'),
  // ผูก LINE กับบัญชีนี้ — ตั๋วมาจากปุ่มในหน้า "งานของฉัน" ใน LINE (ดู server/src/lib/lineBridge.js)
  linkLine: (t) => request('/auth/line-link', { method: 'POST', body: { t } }),
  // กรอกรหัสผูก LINE 6 หลักจากแอดมิน ในหน้าที่เปิดจาก LINE → ผูกแล้วเข้าระบบทันที ไม่ใช้รหัสผ่าน (คืน session)
  lineCodeLogin: (t, code) => request('/auth/line-code', { method: 'POST', credentialCheck: true, body: { t, code } }),

  forgotPassword: (email) => request('/auth/forgot-password', { method: 'POST', body: { email } }),
  resetPassword: (body) => request('/auth/reset-password', { method: 'POST', body }),
  changePassword: (body) => request('/auth/change-password', { method: 'POST', body }),

  meta: () => request('/employees/meta'),
  summary: () => request('/employees/summary'),

  listEmployees: (params) => request(`/employees?${new URLSearchParams(params)}`),
  getEmployee: (id) => request(`/employees/${id}`),
  createEmployee: (body) => request('/employees', { method: 'POST', body }),
  updateEmployee: (id, body) => request(`/employees/${id}`, { method: 'PATCH', body }),
  /** ตรวจรหัสพนักงานที่กรอกเองว่าว่างไหม — except = รหัสของคนที่กำลังแก้ (ไม่นับว่าซ้ำกับตัวเอง) */
  checkEmployeeId: (id, except) => {
    const params = new URLSearchParams({ id });
    if (except) params.set('except', except);
    return request(`/employees/check-id?${params}`);
  },
  resignEmployee: (id, resign_date) =>
    request(`/employees/${id}`, { method: 'DELETE', body: { resign_date } }),
  deleteEmployee: (id) => request(`/employees/${id}?hard=true`, { method: 'DELETE' }),
  // ปลด LINE ที่ผูกไว้ (เข้าระบบด้วย LINE) — เจ้าตัวต้อง login รหัสผ่าน 1 ครั้งเพื่อผูกใหม่
  unlinkEmployeeLine: (id) => request(`/employees/${id}/line`, { method: 'DELETE' }),
  /** รีเซ็ตรหัสผ่านเป็นรหัสเริ่มต้น (11 ธ.ค. 2569) — เข้าแล้วถูกบังคับตั้งใหม่ · เซสชันเดิมถูกตัด */
  resetEmployeePassword: (id) => request(`/employees/${id}/reset-password`, { method: 'POST' }),
  // ออกรหัสผูก LINE 6 หลัก — เจ้าตัวพิมพ์รหัสใน LINE @kinjobs แล้วผูกทันที ไม่ต้องใช้รหัสผ่าน (คืน { code, expires_at })
  createEmployeeLineCode: (id) => request(`/employees/${id}/line-code`, { method: 'POST' }),

  /** แนบรูปพนักงานทับของเดิม — ส่ง image: null เพื่อลบรูป (คืนข้อมูลพนักงานที่อัปเดตแล้ว) */
  setEmployeePhoto: (id, image) => request(`/employees/${id}/photo`, { method: 'PUT', body: { image } }),

  /**
   * URL รูปพนักงาน — ใส่ตรงๆ ใน <img src> ได้ (เบราว์เซอร์แนบคุกกี้ session ไปเอง)
   * version = updated_at ของพนักงาน: เปลี่ยนรูปแล้ว URL เปลี่ยนตาม เบราว์เซอร์จึงไม่หยิบรูปเก่าที่แคชไว้มาโชว์
   */
  employeePhotoUrl: (id, version) =>
    `/api/employees/${id}/photo${version ? `?v=${encodeURIComponent(version)}` : ''}`,

  listCertificates: (id) => request(`/employees/${id}/certificates`),
  addCertificate: (id, body) => request(`/employees/${id}/certificates`, { method: 'POST', body }),
  deleteCertificate: (id, certificateId) =>
    request(`/employees/${id}/certificates/${certificateId}`, { method: 'DELETE' }),

  /** แนบรูปทับของเดิม — ส่ง image: null เพื่อลบรูป (ใบรับรองยังอยู่) */
  setCertificateImage: (id, certificateId, image) =>
    request(`/employees/${id}/certificates/${certificateId}/image`, { method: 'PUT', body: { image } }),

  /** URL ของรูป — ใส่ตรงๆ ใน <img src> ได้ (เบราว์เซอร์แนบคุกกี้ session ไปเอง) */
  certificateImageUrl: (id, certificateId) =>
    `/api/employees/${id}/certificates/${certificateId}/image`,

  // ---------- ผลงาน (โปรไฟล์พนักงาน) ----------
  listPortfolio: (id) => request(`/employees/${id}/portfolio`),
  addPortfolio: (id, body) => request(`/employees/${id}/portfolio`, { method: 'POST', body }),
  /** แก้ได้เฉพาะชื่อกับคำอธิบาย — รูปเปลี่ยนไม่ได้ */
  updatePortfolio: (id, portfolioId, body) =>
    request(`/employees/${id}/portfolio/${portfolioId}`, { method: 'PATCH', body }),
  deletePortfolio: (id, portfolioId) =>
    request(`/employees/${id}/portfolio/${portfolioId}`, { method: 'DELETE' }),
  portfolioImageUrl: (id, portfolioId) =>
    `/api/employees/${id}/portfolio/${portfolioId}/image`,

  // ---------- แพ็คเกจบริการ (ตารางเรท: เกรด × รูปแบบ × CG/NA/PN) ----------
  packageMatrix: () => request('/packages/matrix'),

  createGrade: (body) => request('/packages/grades', { method: 'POST', body }),
  updateGrade: (id, body) => request(`/packages/grades/${id}`, { method: 'PATCH', body }),
  deleteGrade: (id) => request(`/packages/grades/${id}`, { method: 'DELETE' }),

  createFormat: (body) => request('/packages/formats', { method: 'POST', body }),
  updateFormat: (id, body) => request(`/packages/formats/${id}`, { method: 'PATCH', body }),
  deleteFormat: (id) => request(`/packages/formats/${id}`, { method: 'DELETE' }),

  /** บันทึกราคาหลายช่องพร้อมกัน — คืนตารางเรทใหม่ทั้งชุด */
  saveRates: (rates) => request('/packages/rates', { method: 'PATCH', body: { rates } }),

  // ---------- แพ็คเกจกายภาพบำบัด (เหมาจำนวนครั้ง — ตกเฉลี่ย/ส่วนลด คำนวณมาจากฝั่ง server) ----------
  listPhysioPackages: () => request('/physio/packages'),
  createPhysioPackage: (body) => request('/physio/packages', { method: 'POST', body }),
  updatePhysioPackage: (id, body) => request(`/physio/packages/${id}`, { method: 'PATCH', body }),
  deletePhysioPackage: (id) => request(`/physio/packages/${id}`, { method: 'DELETE' }),
  /** จัดลำดับใหม่ (ส่ง id ทั้งชุดตามลำดับที่ต้องการ) — คืนรายการที่เรียงแล้ว */
  reorderPhysioPackages: (order) => request('/physio/reorder', { method: 'PATCH', body: { order } }),

  // ---------- ลูกค้า ----------
  listCustomers: (params) => request(`/customers?${new URLSearchParams(params)}`),
  getCustomer: (id) => request(`/customers/${id}`),
  createCustomer: (body) => request('/customers', { method: 'POST', body }),
  updateCustomer: (id, body) => request(`/customers/${id}`, { method: 'PATCH', body }),
  deleteCustomer: (id) => request(`/customers/${id}`, { method: 'DELETE' }),

  // ---------- ผู้รับการดูแล (Patient) — แฟ้มถาวรของคนที่ถูกดูแล ผูกใต้ลูกค้า ----------
  listPatients: (params) => request(`/patients?${new URLSearchParams(params)}`),
  getPatient: (id) => request(`/patients/${id}`),
  createPatient: (body) => request('/patients', { method: 'POST', body }),
  /** ตรวจรหัสผู้รับบริการ (KN…) ว่าว่างไหม — except = รหัสของแฟ้มที่กำลังแก้ (ไม่นับว่าซ้ำกับตัวเอง) */
  checkPatientId: (id, except) => {
    const params = new URLSearchParams({ id });
    if (except) params.set('except', except);
    return request(`/patients/check-id?${params}`);
  },
  updatePatient: (id, body) => request(`/patients/${id}`, { method: 'PATCH', body }),
  deletePatient: (id) => request(`/patients/${id}`, { method: 'DELETE' }),

  // ---------- ของฉัน (พนักงานภาคสนาม — เห็นเฉพาะเคส/กะตัวเอง) ----------
  myCases: () => request('/my/cases'),
  myCase: (id) => request(`/my/cases/${id}`),
  // แชทเคสกับญาติ (24 ต.ค. 2569) — ไทม์ไลน์เดียวกับหน้า "ดูการดูแล" ของญาติและหน้าเคสของทีม
  myFamilyMessages: (id) => request(`/my/cases/${id}/family-messages`),
  postMyFamilyMessage: (id, body) => request(`/my/cases/${id}/family-messages`, { method: 'POST', body }),
  myFamilyPhotoUrl: (id, mid) => `/api/my/cases/${id}/family-messages/${mid}/photo`,
  myCalendar: ({ year, month }) => request(`/my/calendar?${new URLSearchParams({ year, month })}`),
  // เสนอเวลาที่สะดวก (นักกายภาพ · 30 พ.ย. 2569) — { case_id } หรือ { month: 'YYYY-MM' }
  myProposals: (params = {}) => request(`/my/proposals?${new URLSearchParams(params)}`),
  myProposalCases: () => request('/my/proposal-cases'),
  proposeTimes: (caseId, body) => request(`/my/cases/${caseId}/proposals`, { method: 'POST', body }),
  withdrawProposal: (id) => request(`/my/proposals/${id}`, { method: 'DELETE' }),

  // ตารางงาน + เช็คอิน/เอาท์
  myToday: () => request('/my/today'),
  /** กระดิ่งแจ้งเตือนของพนักงาน — { items, unread } · ids ไม่ส่ง = อ่านทั้งหมด */
  myNotifications: () => request('/my/notifications'),
  readMyNotifications: (ids) => request('/my/notifications/read', { method: 'POST', body: ids ? { ids } : {} }),
  /* ---------- พาร์ทเนอร์ (ผู้รับเหมาช่วงรายครั้ง · 21 พ.ย. 2569 · server/src/partners/) ---------- */
  // หลังบ้าน KIN
  partners: () => request('/partners'),
  partnerLogoUrl: (id, v) => `/api/partner-logos/${id}?v=${v ?? 0}`,
  setPartnerLogo: (id, image) => request(`/partners/${id}/logo`, { method: 'PUT', body: { image } }),
  createPartner: (body) => request('/partners', { method: 'POST', body }),
  updatePartner: (id, body) => request(`/partners/${id}`, { method: 'PATCH', body }),
  deletePartner: (id) => request(`/partners/${id}`, { method: 'DELETE' }),
  partnerPeople: (id) => request(`/partners/${id}/people`),
  createPartnerLead: (id, body) => request(`/partners/${id}/leads`, { method: 'POST', body }),
  updatePartnerPerson: (id, employeeId, body) => request(`/partners/${id}/people/${employeeId}`, { method: 'PATCH', body }),
  /** รีเซ็ตรหัสผ่านหัวหน้าพาร์ทเนอร์เป็นรหัสเริ่มต้น (เข้าแล้วถูกบังคับตั้งใหม่) */
  resetPartnerPassword: (id, employeeId) => request(`/partners/${id}/people/${employeeId}/reset-password`, { method: 'POST' }),
  partnerAttention: () => request('/partners/attention'),
  partnersSummary: (month) => request(`/partners/summary?month=${month}`),
  partnerSummaryAdmin: (id, month) => request(`/partners/${id}/summary?month=${month}`),
  payPartner: (id, body) => request(`/partners/${id}/payments`, { method: 'POST', body }),
  sendVisitToPartner: (visitId, partnerId) => request(`/partners/visits/${visitId}/send`, { method: 'POST', body: { partner_id: partnerId } }),
  pullVisitFromPartner: (visitId, assignedTo) => request(`/partners/visits/${visitId}/pull`, { method: 'POST', body: { assigned_to: assignedTo ?? null } }),
  // หัวหน้าพาร์ทเนอร์
  partnerMe: () => request('/partner/me'),
  partnerVisits: (tab) => request(`/partner/visits?tab=${tab}`),
  partnerCandidates: (visitId) => request(`/partner/visits/${visitId}/candidates`),
  partnerVisit: (visitId) => request(`/partner/visits/${visitId}`),
  partnerAccept: (visitId, employeeId) => request(`/partner/visits/${visitId}/accept`, { method: 'POST', body: { employee_id: employeeId } }),
  partnerReject: (visitId, reason) => request(`/partner/visits/${visitId}/reject`, { method: 'POST', body: { reason: reason || null } }),
  // หัวหน้าพาร์ทเนอร์ลงรายงาน + เวลาเริ่ม–จบที่ไปจริง (27 พ.ย. 2569) — แทนเช็คอินของพนักงานพาร์ทเนอร์
  partnerReport: (visitId, body) => request(`/partner/visits/${visitId}/report`, { method: 'POST', body }),
  partnerTeam: () => request('/partner/team'),
  partnerAddPerson: (body) => request('/partner/team', { method: 'POST', body }),
  partnerPerson: (employeeId) => request(`/partner/team/${employeeId}`),
  partnerUpdatePerson: (employeeId, body) => request(`/partner/team/${employeeId}`, { method: 'PATCH', body }),
  partnerSummary: (month) => request(`/partner/summary?month=${month}`),

  /** แจ้งเตือนบนมือถือ (lib/push.js) — { enabled, public_key, subscribed } · สมัคร/เลิก/ทดสอบต่อเครื่อง (endpoint) */
  pushStatus: (endpoint) => request(`/my/push${endpoint ? `?${new URLSearchParams({ endpoint })}` : ''}`),
  pushSubscribe: (sub) => request('/my/push', { method: 'POST', body: sub }),
  pushUnsubscribe: (endpoint) => request('/my/push', { method: 'DELETE', body: endpoint ? { endpoint } : {} }),
  pushTest: (endpoint) => request('/my/push/test', { method: 'POST', body: { endpoint } }),
  myAttendance: (month) => request(`/my/attendance${month ? `?month=${month}` : ''}`),
  /** สลิปค่าตอบแทนของตัวเอง — เฉพาะรอบที่จ่ายจริงแล้ว */
  myPayslips: () => request('/my/payslips'),
  /** สรุปค่าตอบแทนรายเดือนของตัวเอง — คืนแถวเดียว (ตัวเลขของผู้เรียกเท่านั้น) */
  myAttendanceReport: (month) => request(`/my/attendance/report${month ? `?month=${month}` : ''}`),
  checkIn: (visitId, body) => request(`/my/visits/${visitId}/check-in`, { method: 'POST', body }),
  checkOut: (visitId, body) => request(`/my/visits/${visitId}/check-out`, { method: 'POST', body }),
  /**
   * รายงานอาการผู้รับบริการของเคสที่ฉันเข้าถึงได้ — เห็นของทุกคนในเคส (ผลัดเวรต้องอ่านของกะก่อนหน้า)
   * แต่แก้ได้เฉพาะใบที่ตัวเองบันทึก และลบไม่ได้ (ให้ผู้จัดการลบจากหลังบ้าน)
   */
  myCaseReports: (id, params = {}) => request(`/my/cases/${id}/reports?${new URLSearchParams(params)}`),
  /** ประวัติการรักษาของผู้รับบริการคนนี้ทั้งหมด (ทุกเคสของคนเดียวกัน ไม่ว่าใครลง) */
  myPatientReports: (id, params = {}) => request(`/my/cases/${id}/patient-reports?${new URLSearchParams(params)}`),
  /** รายงานของกะเดียว (หน้างานวันนี้) — เคส/กะมาจากตัวกะเอง ไม่ต้องส่ง case_id */
  myVisitReports: (visitId) => request(`/my/visits/${visitId}/reports`),
  /** URL รูปแผลที่แนบในรายงาน — ใส่ใน <img src> ได้ (คุกกี้ session ไปด้วยอัตโนมัติ) */
  myReportImageUrl: (caseId, reportId, imageId) => `/api/my/cases/${caseId}/reports/${reportId}/images/${imageId}`,
  myReportPhotoUrl: (caseId, reportId) => `/api/my/cases/${caseId}/reports/${reportId}/photo`,
  /** ลงรายงานย้อนหลังจากหน้าเคส — body ต้องมี visit_id (กะของตัวเองที่ถึงวันแล้ว) */
  addMyCaseReport: (caseId, body) => request(`/my/cases/${caseId}/reports`, { method: 'POST', body }),
  addMyVisitReport: (visitId, body) => request(`/my/visits/${visitId}/reports`, { method: 'POST', body }),
  updateMyCaseReport: (id, reportId, body) =>
    request(`/my/cases/${id}/reports/${reportId}`, { method: 'PATCH', body }),

  /** URL รูปเซลฟี่ตอนเช็คอิน — ใส่ใน <img src> ได้ (คุกกี้ session ไปด้วยอัตโนมัติ) */
  visitPhotoUrl: (visitId) => `/api/my/visits/${visitId}/photo`,

  // ---------- เคส ----------
  caseSummary: ({ year, month } = {}) => {
    const params = new URLSearchParams();
    if (year) params.set('year', year);
    if (year && month) params.set('month', month); // เดือนไม่มีความหมายถ้าไม่ระบุปี
    return request(`/cases/summary${params.size ? `?${params}` : ''}`);
  },
  casePeriods: () => request('/cases/periods'),
  /** ข้อมูลกราฟหน้าภาพรวม — { today, visits[21 วัน], monthly[12 เดือน], workload[8 คน] } */
  caseDashboard: () => request('/cases/dashboard'),
  /* ใช้ชุดเดียวร่วมกันทั้งแอป 60 วินาที (ตรวจความเร็ว 24 พ.ย. 2569) — เดิมดึงใหม่ทุกหน้า/ทุกครั้งที่เปิดเคส
     ตัวเลขเคสที่ถืออยู่เปลี่ยนเมื่อจับคู่/ยกเลิก: บันทึกอะไรจากเครื่องนี้แล้วล้างทันที (ดู kept) · คนอื่นแก้จากอีกเครื่อง ช้าไม่เกิน 1 นาที */
  assignableEmployees: () => request('/cases/assignable-employees', { keep: 60_000 }),

  listCases: (params) => request(`/cases?${new URLSearchParams(params)}`),
  getCase: (id) => request(`/cases/${id}`),
  createCase: (body) => request('/cases', { method: 'POST', body }),
  updateCase: (id, body) => request(`/cases/${id}`, { method: 'PATCH', body }),
  deleteCase: (id) => request(`/cases/${id}`, { method: 'DELETE' }),

  // ตารางงานรายเดือน — เคสที่ช่วงวันให้บริการคาบเกี่ยวเดือนที่ขอ (employee_id เว้นว่าง = ทุกคน)
  caseCalendar: ({ year, month, employee_id }) => {
    const params = new URLSearchParams({ year, month });
    if (employee_id) params.set('employee_id', employee_id);
    return request(`/cases/calendar?${params}`);
  },

  // ---------- การมาทำงาน / เช็คอิน (ฝั่ง admin) ----------
  attendance: ({ month, employee_id } = {}) => {
    const params = new URLSearchParams();
    if (month) params.set('month', month);
    if (employee_id) params.set('employee_id', employee_id);
    return request(`/cases/attendance${params.size ? `?${params}` : ''}`);
  },
  attendanceExceptions: () => request('/cases/attendance/exceptions'),
  /** คิวกะที่ทำงานจบแล้วแต่ยังไม่ได้อนุมัติค่าจ้าง */
  pendingApprovals: ({ month, employee_id } = {}) => {
    const params = new URLSearchParams();
    if (month) params.set('month', month);
    if (employee_id) params.set('employee_id', employee_id);
    return request(`/cases/attendance/pending${params.size ? `?${params}` : ''}`);
  },
  /** อนุมัติ/ไม่อนุมัติค่าจ้างของกะที่เลือก — approve=false ต้องมีเหตุผล */
  decidePay: (visit_ids, approve, reason = null) =>
    request('/cases/attendance/decide', { method: 'POST', body: { visit_ids, approve, reason } }),
  /** อนุมัติค่าจ้างของกะที่ทำจบแล้วทั้งเคสในครั้งเดียว */
  approveCasePay: (caseId) => request(`/cases/${caseId}/approve-pay`, { method: 'POST' }),
  /** สรุปค่าตอบแทนรายเดือนต่อพนักงาน (payroll) — ไม่ส่ง employee_id = ทุกคน */
  attendanceReport: (month, employee_id) => {
    const params = new URLSearchParams();
    if (month) params.set('month', month);
    if (employee_id) params.set('employee_id', employee_id);
    return request(`/cases/attendance/report${params.size ? `?${params}` : ''}`);
  },
  /** แปลงที่อยู่เป็นพิกัด (ผ่าน server) — คืน { lat, lng, formatted } */
  geocodeAddress: (address) => request('/cases/geocode', { method: 'POST', body: { address } }),
  /** อ่านพิกัด + ที่อยู่ จากลิงก์ Google Maps ที่วางมา */
  resolveMapLink: (url) => request('/cases/resolve-map-link', { method: 'POST', body: { url } }),
  /**
   * ค้นหาสถานที่จากการพิมพ์ชื่อ/ที่อยู่ — คืนรายการให้เลือก
   * near = พิกัดที่หน้าเว็บมีอยู่แล้ว (ไม่บังคับ) ส่งไปเพื่อให้ผลใกล้จุดนั้นขึ้นก่อน
   */
  searchPlace: (query, near) =>
    request('/cases/search-place', {
      method: 'POST',
      body: { query, near_lat: near?.lat ?? null, near_lng: near?.lng ?? null },
    }),
  /** admin แก้กะ (ปิดกะค้าง/แก้เวลา/เคลียร์ธง) */
  adjustVisit: (caseId, visitId, body) =>
    request(`/cases/${caseId}/visits/${visitId}/adjust`, { method: 'PATCH', body }),
  /** URL รูปเซลฟี่เช็คอินของกะ (ฝั่ง admin) — ใส่ใน <img src> ได้ */
  visitCheckinPhotoUrl: (caseId, visitId) => `/api/cases/${caseId}/visits/${visitId}/photo`,

  // ---------- แจ้งเตือนอัตโนมัติ ----------
  /** ดูว่าตอนนี้มีของค้างอะไรบ้าง (ไม่ส่งอีเมล) */
  digestPreview: () => request('/notify/digest-preview'),
  /**
   * ของค้างทั้งระบบสำหรับกระดิ่งบนแถบเมนู — คืน { total, groups }
   * groups.payroll มาเฉพาะผู้จัดการ (server ตัดออกให้ตำแหน่งอื่น ดู notify/alerts.js)
   */
  alerts: () => request('/notify/alerts'),
  /**
   * ส่งสรุปของค้างทางอีเมลเดี๋ยวนี้ — ปกติ cron ส่งให้เองวันละครั้ง ปุ่มนี้ไว้ทดสอบ/ส่งซ้ำ
   * เป็น POST เพราะสั่งให้ระบบ "ทำอะไรบางอย่าง" (ส่งอีเมลจริง) ไม่ใช่แค่อ่านข้อมูล
   * ทาง GET เหลือไว้ให้ cron เท่านั้นและไม่รับคุกกี้แล้ว
   */
  sendDailyDigest: () => request('/notify/daily-digest', { method: 'POST' }),

  // ---------- แบบประเมินความพึงพอใจจากญาติผู้รับบริการ ----------
  /* สองเส้นแรกเป็นของหน้าสาธารณะ (/review/:token) — ไม่ต้อง login และห้ามต้อง
     คนกรอกคือญาติผู้รับบริการ ไม่ใช่พนักงาน จึงไม่มีบัญชีในระบบให้ใช้ตั้งแต่ต้น */
  /** ชื่อพนักงานเจ้าของลิงก์ — ใช้โชว์บนหัวฟอร์มว่ากำลังประเมินใครอยู่ */
  reviewForm: (token) => request(`/reviews/form/${encodeURIComponent(token)}`),
  submitReview: (token, body) =>
    request(`/reviews/form/${encodeURIComponent(token)}`, { method: 'POST', body }),

  /** คะแนนรวมของทุกคนที่เปิดรับประเมิน — คนที่ยังไม่มีใบอยู่ในรายการด้วย (review_count = 0) */
  reviewSummary: () => request('/reviews/summary'),
  /** รายบุคคล: คะแนนรวม · ค่าเฉลี่ยรายหัวข้อ · การแจกแจงดาว · ความเห็นทุกใบ */
  employeeReviews: (id) => request(`/reviews/employees/${id}`),
  /** ลิงก์ประเมินของพนักงานคนนี้ — ยังไม่เคยมีก็ออกให้ตอนเรียกครั้งแรก */
  reviewLink: (id) => request(`/reviews/employees/${id}/link`),
  /** ออกลิงก์ใหม่ — ลิงก์/QR เดิมที่แจกไปแล้วใช้ไม่ได้ทันที */
  rotateReviewLink: (id) => request(`/reviews/employees/${id}/link`, { method: 'POST' }),
  deleteReview: (reviewId) => request(`/reviews/entries/${reviewId}`, { method: 'DELETE' }),

  // ---------- ใบแจ้งหนี้ ----------
  listInvoices: (params = {}) => request(`/invoices?${new URLSearchParams(params)}`),
  /** ใบแจ้งหนี้ทั้งชุดในช่วงวันที่ออก (issued_from/issued_to) + ตัวกรองเดียวกับรายการ — สำหรับ CSV · คืน { data, truncated } */
  exportInvoices: (params = {}) => request(`/invoices/export?${new URLSearchParams(params)}`),
  /** CSV รายบรรทัด + เฉลี่ยตามช่วงบริการ — from/to = ช่วงที่เลือก (server/src/invoices/exportLines.js) */
  exportInvoiceLines: (params = {}) => request(`/invoices/export-lines?${new URLSearchParams(params)}`),
  /** รายงานภาษีขาย — { month: 'YYYY-MM' } หรือ { from, to } ช่วงวันที่ (server/src/invoices/salesTax.js) */
  salesTaxReport: (params) => request(`/invoices/sales-tax?${new URLSearchParams(params)}`),
  /** ยอดสรุปใบแจ้งหนี้ — ส่งตัวกรองชุดเดียวกับ listInvoices เพื่อให้ตัวเลขตรงกับรายการที่แสดงอยู่ */
  invoiceSummary: (params = {}) => request(`/invoices/summary?${new URLSearchParams(params)}`),
  /**
   * รายได้ตามช่วงเวลาสำหรับกราฟ — นับเฉพาะใบที่ชำระแล้ว ยึดวันที่รับเงิน
   * bucket: 'day' (ปริยาย 30 วัน) | 'week' (ปริยาย 12 สัปดาห์) · ช่องที่ไม่มีรายได้คืนมาเป็น 0 ครบทุกช่อง
   */
  invoiceRevenue: ({ bucket = 'day', points } = {}) => {
    const params = new URLSearchParams({ bucket });
    if (points) params.set('points', points);
    return request(`/invoices/revenue?${params}`);
  },
  /** รายได้ตาม BU ชุดใหม่ (invoices/buReport.js · 20 พ.ย. 2569) — part: overview · margin · recognition · receivables · customers · pricing */
  revenueBu: (part, params) => request(`/invoices/revenue-bu/${part}${params ? `?${new URLSearchParams(params)}` : ''}`),
  /** เป้ารายได้รายเดือนต่อ BU ของทั้งปี (ค.ศ.) · บันทึกได้เฉพาะ Super Admin/ผู้จัดการ — rows: [{ month: 'YYYY-MM', bu, amount|null }] */
  revenueTargets: (year) => request(`/invoices/revenue-bu/targets?year=${year}`),
  saveRevenueTargets: (year, rows) => request('/invoices/revenue-bu/targets', { method: 'PUT', body: { year, rows } }),
  getInvoice: (id) => request(`/invoices/${id}`),
  // ส่งใบเข้า LINE ลูกค้า (24 ต.ค. 2569) · ลิงก์สาธารณะของลูกค้า
  invoiceLine: (id) => request(`/invoices/${id}/line`),
  sendInvoiceLine: (id) => request(`/invoices/${id}/line`, { method: 'POST' }),
  invoiceShareLink: (id) => request(`/invoices/${id}/share-link`, { method: 'POST' }),
  publicBill: (token) => request(`/public/bill/${encodeURIComponent(token)}`),
  publicBillSlip: (token, file) => uploadPublicImage(`/public/bill/${encodeURIComponent(token)}/slip`, file),
  createInvoice: (body) => request('/invoices', { method: 'POST', body }),
  /** เคสที่ไม่มีใบแจ้งหนี้เหลืออยู่ (ไม่นับใบที่ยกเลิก) — ไว้เสนอปุ่มออกใบ */
  casesWithoutInvoice: () => request('/invoices/cases-without-invoice'),
  /** ค่าใช้จ่ายเพิ่มเติม (อุปกรณ์/หัตถการที่เพิ่มหลังออกใบแพ็คเกจ) ที่ยังไม่ได้ออกใบ — { items, total } */
  unbilledExtras: (caseId) => request(`/invoices/extras?${new URLSearchParams({ case_id: caseId })}`),
  /** เคสที่มีค่าใช้จ่ายเพิ่มเติมรอออกใบ — ไว้เสนอปุ่มออกใบค่าใช้จ่ายเพิ่มเติม */
  casesWithExtras: () => request('/invoices/cases-with-extras'),
  /** ออกใบค่าใช้จ่ายเพิ่มเติมเป็นใบใหม่ (ใบร่าง เก็บเต็มจำนวน) — ไม่แตะใบแพ็คเกจเดิม */
  createExtrasInvoice: (caseId) => request('/invoices/extras', { method: 'POST', body: { case_id: caseId } }),
  updateInvoice: (id, body) => request(`/invoices/${id}`, { method: 'PATCH', body }),
  refreshInvoice: (id) => request(`/invoices/${id}/refresh`, { method: 'POST' }),
  /** รับทราบว่าเคสเปลี่ยนแพ็คเกจหลังออกใบ และใบยังใช้ได้ตามเดิม (ปิดป้าย service_stale) */
  acknowledgeInvoiceService: (id) => request(`/invoices/${id}/acknowledge-service`, { method: 'POST' }),
  /**
   * เลือกวิธีเก็บเงินของใบ (ทำครั้งเดียวตอนยังเป็นร่าง)
   * { mode: 'full' } = เก็บเต็มจำนวนในใบเดียว
   * { mode: 'deposit', deposit_amount } = ใบนี้กลายเป็นใบมัดจำ แล้วระบบออกใบส่วนที่เหลือตามมาให้
   */
  setInvoiceBillingPlan: (id, body) => request(`/invoices/${id}/billing-plan`, { method: 'POST', body }),
  /**
   * แก้ยอดมัดจำของแผนที่แบ่งใบไว้แล้ว — เรียกที่ "ใบมัดจำ" เท่านั้น
   * ยอดเต็มของแผนไม่เปลี่ยน ใบส่วนที่เหลือถูกคิดใหม่ให้เองในทรานแซกชันเดียวกัน
   */
  updateDepositAmount: (id, body) => request(`/invoices/${id}/deposit`, { method: 'PATCH', body }),
  /** ใบคู่ในแผนเดียวกัน (มัดจำ ↔ ส่วนที่เหลือ) */
  invoicePlan: (id) => request(`/invoices/${id}/plan`),
  issueInvoice: (id) => request(`/invoices/${id}/issue`, { method: 'POST' }),
  payInvoice: (id, body) => request(`/invoices/${id}/pay`, { method: 'POST', body }),
  /** ยกเลิกรายการรับชำระที่บันทึกผิด (กรอกยอดผิด/บันทึกซ้ำ) — ต้องบอกเหตุผล · คืนใบที่อัปเดตแล้ว */
  voidInvoicePayment: (id, paymentId, reason) =>
    request(`/invoices/${id}/payments/${paymentId}/void`, { method: 'POST', body: { reason } }),
  /* ลิงก์บิลสาธารณะของใบนี้ — ดูว่ายังเปิดได้กี่ลิงก์ และปิดเมื่อส่งผิดห้อง/ถูกส่งต่อ
     (Codex ข้อ 10 · 8 พ.ย. 2569 · อายุ 180 วันคงเดิมตามคำเคาะ ดร.) */
  invoiceShareLinks: (id) => request(`/invoices/${id}/share-links`),
  revokeInvoiceShareLinks: (id, reason = null, token_hash = null) =>
    request(`/invoices/${id}/share-links/revoke`, { method: 'POST', body: { reason, token_hash } }),
  // reasonId = หมวดเหตุผล (categories โดเมน cancel_invoice) — เลือกแล้ว reason เป็นรายละเอียดเพิ่ม ไม่บังคับ
  cancelInvoice: (id, reason, reasonId = null) =>
    request(`/invoices/${id}/cancel`, { method: 'POST', body: { reason, reason_id: reasonId } }),
  /** ใบลดหนี้/เพิ่มหนี้ — ทางเดียวที่ปรับยอดใบที่ออกแล้ว (ดู server/src/invoices/ledger.js) */
  createInvoiceAdjustment: (id, body) => request(`/invoices/${id}/adjustments`, { method: 'POST', body }),
  cancelInvoiceAdjustment: (id, noteId, reason) =>
    request(`/invoices/${id}/adjustments/${noteId}/cancel`, { method: 'POST', body: { reason } }),
  /** แก้วันที่/ช่องทาง/หมายเหตุของเงินคืน — ยอดแก้ไม่ได้ · คืนใบที่อัปเดตแล้ว */
  updateInvoiceRefund: (id, refundId, body) =>
    request(`/invoices/${id}/refunds/${refundId}`, { method: 'PATCH', body }),
  deleteInvoice: (id) => request(`/invoices/${id}`, { method: 'DELETE' }),
  /** สลิปโอนเงินของลูกค้า — image เป็น data URL ที่ย่อแล้ว (compressImage) · คืนใบที่อัปเดตแล้ว */
  addInvoiceSlip: (id, image) => request(`/invoices/${id}/slips`, { method: 'POST', body: { image } }),
  deleteInvoiceSlip: (id, slipId) => request(`/invoices/${id}/slips/${slipId}`, { method: 'DELETE' }),
  rejectInvoiceSlip: (id, slipId, reason) =>
    request(`/invoices/${id}/slips/${slipId}/reject`, { method: 'POST', body: { reason } }),
  /** URL รูปสลิป — ใส่ตรงๆ ใน <img src> ได้ (เบราว์เซอร์แนบคุกกี้ session ไปเอง) */
  invoiceSlipUrl: (id, slipId) => `/api/invoices/${id}/slips/${slipId}/image`,

  // ---------- รอบจ่ายค่าตอบแทนพนักงาน ----------
  /** ใครจะได้เท่าไหร่ถ้าปิดรอบที่วันนี้ — ดูก่อนกดเปิดรอบจริง */
  payrollPreview: (period_to) => request(`/payroll/preview?period_to=${period_to}`),
  listPayrollRuns: (params = {}) => request(`/payroll?${new URLSearchParams(params)}`),
  getPayrollRun: (id) => request(`/payroll/${id}`),
  createPayrollRun: (body) => request('/payroll', { method: 'POST', body }),
  /** ดึงค่าจ้างที่ปล่อยเพิ่มหลังเปิดรอบเข้ามาใหม่ทั้งรอบ */
  rebuildPayrollRun: (id) => request(`/payroll/${id}/rebuild`, { method: 'POST' }),
  /** ค่าจ้างทุกก้อนในสลิปใบหนึ่ง — หนึ่งบรรทัด = ค่าจ้างหนึ่งก้อนของหนึ่งเคส */
  payrollItemPayouts: (id, itemId) => request(`/payroll/${id}/items/${itemId}/payouts`),
  /** เอาคนออกจากรอบนี้ — กะของเขากลับเข้ากองรอจ่าย ไปโผล่รอบถัดไปเอง */
  removePayrollItem: (id, itemId) => request(`/payroll/${id}/items/${itemId}`, { method: 'DELETE' }),
  payPayrollRun: (id, body) => request(`/payroll/${id}/pay`, { method: 'POST', body }),
  // หน้าจัดการสิทธิ์รายตำแหน่ง (Super Admin · ผู้จัดการ)
  permissions: () => request('/permissions'),
  savePermissions: (position, permissions) => request(`/permissions/${position}`, { method: 'PUT', body: { permissions } }),
  resetPermissions: (position) => request(`/permissions/${position}`, { method: 'DELETE' }),

  // หมวดหมู่ cat / sub cat — server/src/categories (อ่านได้ทุกคน · all=1 รวมที่ปิดแล้ว ต้องมีสิทธิ์ categories)
  categories: (params = {}) => request(`/categories?${new URLSearchParams(params)}`),
  createCategory: (body) => request('/categories', { method: 'POST', body }),
  updateCategory: (id, body) => request(`/categories/${id}`, { method: 'PATCH', body }),
  // จัดรายการเข้าหมวดย่อย (แทนทั้งชุด · แคตตาล็อก) — คืน { categories } ทั้งโดเมน
  // ราคาของรายการในแคตตาล็อก (หัตถการ ครั้ง/วัน/เดือน · อุปกรณ์ เช่า/ขาย) — แทนทั้งชุดของรายการนั้น
  setCatalogPrice: (body) => request('/categories/prices', { method: 'PUT', body }),
  setCategoryItems: (id, itemKeys) => request(`/categories/${id}/items`, { method: 'PUT', body: { item_keys: itemKeys } }),

  // บันทึกการใช้งาน (Super Admin) — server/src/audit/routes.js
  auditLogs: (params = {}) => request(`/audit-logs?${new URLSearchParams(params)}`),
  // บันทึกการเงิน (server/src/finance) — today = ตัวเลขสด + จดเป็นยอดของวันนี้ · snapshots/events รับ { from, to }
  financeToday: () => request('/finance-log/today'),
  financeSnapshots: (params) => request(`/finance-log/snapshots?${new URLSearchParams(params)}`),
  financeEvents: (params) => request(`/finance-log/events?${new URLSearchParams(params)}`),
  auditMeta: () => request('/audit-logs/meta'),
  exportAuditLogs: (params = {}) => request(`/audit-logs/export?${new URLSearchParams(params)}`),
  // เปิดรอบ + จ่ายในคำขอเดียว — ส่ง payout_ids จากพรีวิวไปให้ server ยืนยันว่าจ่ายตรงชุดที่เห็น
  payPayrollNow: (body) => request('/payroll/pay-now', { method: 'POST', body }),
  cancelPayrollRun: (id) => request(`/payroll/${id}/cancel`, { method: 'POST' }),

  // วันนัดให้บริการของเคส — ทุกตัวคืน "รายการวันนัดล่าสุดทั้งหมด" กลับมา ไม่ต้องดึงซ้ำเอง
  listVisits: (id) => request(`/cases/${id}/visits`),
  physioQuota: (id, opts) => request(`/cases/${id}/physio-quota`, opts),
  physioAddons: (id) => request(`/cases/${id}/physio-addons`),
  /** รวมแพ็กกายภาพเสริมที่เปิดแยกไว้ เข้าเป็นส่วนหนึ่งของเคส Homecare (เก็บเงินในใบของ Homecare) */
  bundleIntoParent: (id) => request(`/cases/${id}/bundle`, { method: 'POST' }),
  /** เคส Homecare ของคนเดียวกันที่เคสกายภาพ (เปิดแยกไว้) นี้ผูกเป็นแพ็กเสริมได้ */
  addonParents: (id) => request(`/cases/${id}/addon-parents`),
  /** จากเคส Homecare: เคสกายภาพของคนเดียวกันที่เปิดแยกไว้และยังไม่ผูก */
  linkableAddons: (id) => request(`/cases/${id}/linkable-addons`),
  /** ผูกเคสกายภาพที่เปิดแยกไว้ เป็นแพ็กเสริมของเคส Homecare (ใบแจ้งหนี้ยังแยก) */
  linkAddon: (id, parentId) => request(`/cases/${id}/link-addon`, { method: 'POST', body: { parent_id: parentId } }),
  /** ยกเลิกการผูกแพ็กกายภาพเสริม (ผูกผิด) — เฉพาะแพ็กที่เก็บเงินใบแยก */
  unlinkAddon: (id) => request(`/cases/${id}/unlink-addon`, { method: 'POST' }),
  /** เพิ่มกะทีละวัน — คืน { visits, added, skipped, conflicts } */
  addVisit: (id, body) => request(`/cases/${id}/visits`, { method: 'POST', body }),
  /** ลงกะหลายวันในครั้งเดียว — ส่ง { dates: [...] } หรือ { from, to, weekdays } · คืนรูปแบบเดียวกับ addVisit */
  addVisits: (id, body) => request(`/cases/${id}/visits/bulk`, { method: 'POST', body }),
  /** เวลาที่นักกายภาพเสนอ รออนุมัติ — ทั้งระบบ (ไม่ส่ง id) หรือของเคสเดียว · ยืนยัน = ลงนัดทันที (คืนแบบ addVisits) */
  pendingProposals: (caseId) => request(caseId ? `/cases/${caseId}/proposals` : '/cases/proposals/pending'),
  approveProposal: (caseId, pid) => request(`/cases/${caseId}/proposals/${pid}/approve`, { method: 'POST' }),
  rejectProposal: (caseId, pid, reason) => request(`/cases/${caseId}/proposals/${pid}/reject`, { method: 'POST', body: { reason } }),
  /** ตรวจก่อนบันทึกว่าวันที่เลือกไว้ชนกับงานอื่นไหม — คืน { conflicts, duplicates } (ไม่บันทึกอะไร) */
  previewVisits: (id, body) => request(`/cases/${id}/visits/preview`, { method: 'POST', body }),
  /** ลบกะของวันที่ระบุ — คืน { visits, deleted, kept } (kept = กะที่เช็คอินแล้ว จึงไม่ลบให้) */
  // employee = ลบเฉพาะนัดของคนนี้ (เคสหลายคน กำลังดูตารางของคนเดียวอยู่) · ไม่ส่ง = ทุกคนในวันนั้น
  // notifyFamily = false → แจ้งยกเลิกเฉพาะพนักงาน · วันที่ผ่านมาแล้วลบได้และไม่แจ้งใคร (15 ธ.ค. 2569)
  deleteVisitsOn: (id, dates, employee = null, { notifyFamily = true } = {}) =>
    request(
      `/cases/${id}/visits?${new URLSearchParams({
        dates: dates.join(','),
        ...(employee ? { employee } : {}),
        ...(notifyFamily ? {} : { notify_family: '0' }),
      })}`,
      { method: 'DELETE' },
    ),
  /** ยกเลิกนัดที่ยังไม่ถึงวันทั้งหมดของเคส — body { reason, reason_id?, employee?, notify_family? } · คืน { visits, deleted, kept } */
  cancelUpcomingVisits: (id, body) => request(`/cases/${id}/visits/cancel-upcoming`, { method: 'POST', body }),
  updateVisit: (id, visitId, body) => request(`/cases/${id}/visits/${visitId}`, { method: 'PATCH', body }),
  /**
   * ย้ายกะจากปฏิทิน — times = { planned_start, planned_end } เมื่อลงช่องเวลาใหม่ (ไม่ส่ง = เวลาคงเดิม)
   * คืน { visit_id, visit_date, ..., conflicts } (conflicts = งานอื่นของคนเดียวกันที่ชน)
   */
  moveVisit: (id, visitId, visitDate, times = {}) =>
    request(`/cases/${id}/visits/${visitId}/move`, { method: 'POST', body: { visit_date: visitDate, ...times } }),
  /** แอดมินส่งเตือนนัดทาง LINE เอง — คืน { staff, family } = จำนวนข้อความที่เข้าคิวส่ง */
  remindVisit: (id, visitId) => request(`/cases/${id}/visits/${visitId}/remind`, { method: 'POST' }),

  // ---------- ค่าจ้างของเคส (ก้อนเดียว ผู้จัดการกดปล่อย) ----------
  /** ยอดเหมา · ปล่อยไปแล้ว · คงเหลือ · ถ้าปล่อยตอนนี้ใครได้เท่าไหร่ */
  /* คิวค่าจ้าง — เคสที่มีเงินให้จัดการทั้งหมด ใช้ที่แท็บ "ปล่อยค่าจ้าง" ของหน้ารอบจ่าย */
  /* pendingOnly = { rows, done_count } เฉพาะเคสที่ค้างจ่าย · ไม่ส่ง = ทุกเคสรวมที่จ่ายครบ (อาร์เรย์) */
  payrollCaseQueue: ({ pendingOnly = false } = {}) =>
    request(`/payroll/case-queue${pendingOnly ? '?view=pending' : ''}`),
  /* ที่มาของยอดรายคนในแท็บสรุป — เคสอะไรบ้าง ใบละเท่าไหร่ */
  payrollEmployeeCases: (month, employeeId) =>
    request(`/payroll/employee-cases?month=${month}&employee_id=${employeeId}`),
  casePayStatus: (id) => request(`/cases/${id}/pay`),
  /** ปล่อยค่าจ้าง — ไม่ส่ง amount = ปล่อยยอดคงเหลือทั้งหมด */
  releaseCasePay: (id, body = {}) => request(`/cases/${id}/pay/release`, { method: 'POST', body }),
  /* ตั้งข้อตกลงส่วนแบ่งของเคส (ใครได้เท่าไหร่) — ส่งรายการว่าง = กลับไปหารเท่ากันทุกคน */
  setCasePayShares: (id, shares) => request(`/cases/${id}/pay/shares`, { method: 'PUT', body: { shares } }),
  /** ถอนก้อนที่ปล่อยผิดคืน (ได้เฉพาะก้อนที่ยังไม่ถูกจ่ายออกไป) */
  cancelCasePayout: (id, payoutId) => request(`/cases/${id}/pay/${payoutId}`, { method: 'DELETE' }),
  // reason = หมายเหตุที่ส่งไปกับข้อความแจ้งยกเลิกนัดทาง LINE (11 พ.ย. 2569) · ไม่ส่ง = ลบแบบเดิม
  // notifyFamily = false → แจ้งเฉพาะพนักงาน (15 ธ.ค. 2569) · นัดที่เลยวันแล้ว server ลบเงียบเสมอ
  deleteVisit: (id, visitId, reason, { notifyFamily = true } = {}) => {
    const body = { ...(reason ? { reason } : {}), ...(notifyFamily ? {} : { notify_family: false }) };
    return request(`/cases/${id}/visits/${visitId}`, { method: 'DELETE', body: Object.keys(body).length ? body : undefined });
  },
  // ---------- รายงานอาการผู้รับบริการ (บันทึกทีละครั้งในเคส) ----------
  /**
   * คลังรายงานของเคส — ล่าสุดอยู่บน แบ่งหน้าเสมอ
   * params: { month: 'YYYY-MM', type: 'abnormal'|'incident'|…, page, per_page }
   * คืน { data, page, per_page, total, has_more, months } — months ไว้ทำตัวเลือกดูย้อนหลัง
   */
  listCaseReports: (id, params = {}, opts) => request(`/cases/${id}/reports?${new URLSearchParams(params)}`, opts),
  // ญาติที่ดูการดูแลผ่าน LINE (เชิญ/ปลด) — server/src/family/routes.js
  familyLinks: (caseId, opts) => request(`/family/cases/${caseId}`, opts),
  createFamilyInvite: (caseId) => request(`/family/cases/${caseId}/invites`, { method: 'POST', body: { consent: true } }),
  revokeFamilyLink: (caseId, linkId) => request(`/family/cases/${caseId}/links/${linkId}`, { method: 'DELETE' }),
  familyMessages: (caseId, opts) => request(`/family/cases/${caseId}/messages`, opts),
  // LINE ของลูกค้าเจ้าของเคส (ทักสอบถามทาง OA Kin HomeCare) + ผูกเป็นญาติคนแรกโดยไม่ต้องส่งรหัส
  caseCustomerLine: (caseId, opts) => request(`/family/cases/${caseId}/customer-line`, opts),
  linkCustomerLine: (caseId) => request(`/family/cases/${caseId}/customer-line`, { method: 'POST', body: { consent: true } }),
  postFamilyMessage: (caseId, body) => request(`/family/cases/${caseId}/messages`, { method: 'POST', body }),
  hideFamilyMessage: (caseId, id) => request(`/family/cases/${caseId}/messages/${id}`, { method: 'DELETE' }),
  familyPhotoUrl: (caseId, id) => `/api/family/cases/${caseId}/messages/${id}/photo`,
  caseReportImageUrl: (id, reportId, imageId) => `/api/cases/${id}/reports/${reportId}/images/${imageId}`,
  caseReportPhotoUrl: (id, reportId) => `/api/cases/${id}/reports/${reportId}/photo`,
  /* request_id ติดไปทุกครั้ง — เน็ตหลุดแล้วกดใหม่ (หรือเบราว์เซอร์ retry) ต้องได้รายงานใบเดิม
     ไม่ใช่สองใบในกะเดียว (Codex ข้อ 6 · 8 พ.ย. 2569) · ผู้เรียกส่ง request_id ของฟอร์มมาเองได้ (ทับตัวที่สุ่มนี้)
     ซึ่งควรทำ — สุ่มใหม่ทุกครั้งที่เรียกแปลว่ากดบันทึกซ้ำได้รหัสใหม่ (ดู CaseReports.jsx) */
  addCaseReport: (id, body) =>
    request(`/cases/${id}/reports`, { method: 'POST', body: { request_id: crypto.randomUUID(), ...body } }),
  updateCaseReport: (id, reportId, body) =>
    request(`/cases/${id}/reports/${reportId}`, { method: 'PATCH', body }),
  deleteCaseReport: (id, reportId) =>
    request(`/cases/${id}/reports/${reportId}`, { method: 'DELETE' }),

  /** ประวัติการทำรายการของเคส (ใครจับคู่/ปิด/ยกเลิก เมื่อไหร่) — ใหม่สุดอยู่บน */
  listCaseEvents: (id) => request(`/cases/${id}/events`),
  // force = ยืนยันมอบหมายทั้งที่เคสยังขาดที่อยู่/เบอร์ (เซิร์ฟเวอร์ตีกลับ 409 มาก่อนหนึ่งรอบ)
  assignCase: (id, employee_id, force = false) =>
    request(`/cases/${id}/assign`, { method: 'POST', body: { employee_id, ...(force ? { force: true } : {}) } }),
  /** ทีมพนักงานของเคส — คนที่ร่วมดูแลนอกเหนือจากผู้รับผิดชอบหลัก (ทุกตัวคืนรายชื่อทีมล่าสุด) */
  listCaseTeam: (id) => request(`/cases/${id}/team`),
  addCaseTeam: (id, employee_id) => request(`/cases/${id}/team`, { method: 'POST', body: { employee_id } }),
  removeCaseTeam: (id, employee_id) => request(`/cases/${id}/team/${employee_id}`, { method: 'DELETE' }),
  unassignCase: (id) => request(`/cases/${id}/unassign`, { method: 'POST' }),
  /** ปิดเคส — force = ยืนยันแล้วว่ารู้ว่ายังมีกะค้าง (ไม่ส่ง = server จะตอบ 409 พร้อมบอกว่าค้างอะไร) */
  closeCase: (id, end_date, force = false) =>
    request(`/cases/${id}/close`, { method: 'POST', body: { end_date, force } }),
  cancelCase: (id, reason, reasonId = null) =>
    request(`/cases/${id}/cancel`, { method: 'POST', body: { reason, reason_id: reasonId } }),
  reopenCase: (id) => request(`/cases/${id}/reopen`, { method: 'POST' }),
};
