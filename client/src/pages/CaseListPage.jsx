import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import CaseModal from '../components/CaseModal.jsx';
import SortHead from '../components/SortHead.jsx';
import NewestSortHead from '../components/NewestSortHead.jsx';
import ErrorBar from '../components/ErrorBar.jsx';
import PageRefresh from '../components/PageRefresh.jsx';
import { SERVICE_KIND_LABELS, MONTH_LABELS, formatBaht, formatDate, toBuddhistYear, caseStage, CASE_STATUS_FILTER_LABELS, bundledPhysioText, totalFee, packQtyText, physioSessionsText } from '../labels.js';
import { formatPhone } from '../lib/phone.js';
import { caseCode } from '../lib/patientCode.js';
import SearchSelect from '../components/SearchSelect.jsx';
import FilterBar from '../components/FilterBar.jsx';
import LoadMore from '../components/LoadMore.jsx';
import { AddonLines } from '../components/CaseAddons.jsx';
import { useIsMobile } from '../lib/mobile.js';
import { useLoadMore } from '../lib/loadMore.js';

const PER_PAGE_OPTIONS = [20, 50, 100];

// คอลัมน์ที่กดเรียงได้ — ต้องตรงกับ enum ของ sort ฝั่ง server (cases/schema.js)
// title ของเคสถูกตั้งอัตโนมัติเป็น "บริการ · ชื่อผู้รับบริการ" การเรียงตาม title จึงคือการเรียงตามบริการ
const SORTABLE = {
  /* "#" = เรียงตามวันที่เปิดเคส (ผู้ใช้ขอ 10 พ.ย. 2569) — รหัสเคสคือรหัส KN ของผู้รับบริการ ไม่ได้ไล่ตามเวลาที่เปิด
     กดครั้งแรกได้ "ใหม่ → เก่า" เลย เพราะคนกดอยากเห็นเคสล่าสุด */
  created_at: { label: '#', hint: 'เรียงตามวันที่เปิดเคส (กดสลับ ใหม่ → เก่า / เก่า → ใหม่)', firstOrder: 'desc' },
  case_id: { label: 'รหัสเคส', hint: 'เรียงตามรหัสผู้รับบริการ (KN)' },
  title: { label: 'บริการ / ผู้รับบริการ', hint: 'เรียงตามชื่อบริการ' },
  start_date: { label: 'เริ่ม / ค่าจ้าง', hint: 'เรียงตามวันเริ่มให้บริการ' },
};

/* ค่าเริ่มต้น = ใหม่สุด (วันที่เปิดเคส) — ตัวเลือกเรียงตามรหัสเคสถูกเอาออกจากเมนู (ผู้ใช้ขอ 16 พ.ย. 2569)
   ถ้ายังเริ่มที่รหัสเคส เมนูจะต้องมีบรรทัด "ตามคอลัมน์ รหัสเคส" โผล่มาแทนทุกครั้งที่เปิดหน้า */
const DEFAULTS = { sort: 'created_at', order: 'desc', per_page: '20', page: '1' };

/* ตัวกรองที่คนใช้มองเป็น "สถานะ" แต่ไม่ใช่สถานะใน DB — คิดจากข้อมูลอื่นของเคส
   ทั้งสามตัวเป็นปลายทางของแถวในกระดิ่งแจ้งเตือน และมีตัวกรองจริงฝั่ง server รออยู่
   (เกณฑ์เขียนไว้ที่เดียวใน cases/repo.js ก้อนเดียวกับที่กระดิ่งใช้นับ)

   ยุบรวมเข้า dropdown สถานะเหมือนหน้าใบแจ้งหนี้ แทนที่จะเพิ่มช่องใหม่ในแถวที่แน่นอยู่แล้ว —
   เลือกพร้อมกับสถานะจริงได้ แต่ไม่มีใครต้องการ (ทุกตัวบังคับสถานะของตัวเองอยู่แล้ว) */
const PSEUDO_STATUS = {
  overdue_close: 'เลยกำหนดปิดเคส',
  no_staff_pay: 'ยังไม่ตั้งค่าจ้าง',
  closed_no_invoice: 'ปิดแล้วยังไม่มีใบแจ้งหนี้',
  ending_soon: 'ใกล้ครบกำหนด (ยังไม่ต่อ)',
};
const PSEUDO_KEYS = Object.keys(PSEUDO_STATUS);

export default function CaseListPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();

  const [periods, setPeriods] = useState([]);
  const [staff, setStaff] = useState([]);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0); // เด้งค่าเพื่อดึงรายการใหม่หลังแก้ไขใน popup

  // เราเป็นคนเปิด popup เองหรือเปล่า — ใช้ตัดสินว่าตอนปิดควรถอยประวัติ (back) หรือลบพารามิเตอร์ทิ้ง
  const pushedOpen = useRef(false);

  /* สถานะของหน้าทั้งหมดอยู่ใน URL ที่เดียว — เดิมอ่านค่าจาก URL ได้แต่ไม่เขียนกลับ
     ตัวกรองที่ผู้ใช้เลือกเองจึงหายทุกครั้งที่รีเฟรช และปุ่มย้อนกลับพาออกจากหน้าแทนที่จะปิด popup */
  const get = (key) => params.get(key) ?? DEFAULTS[key] ?? '';
  const q = get('q');
  const status = CASE_STATUS_FILTER_LABELS[get('status')] ? get('status') : '';
  const serviceKind = SERVICE_KIND_LABELS[get('service_kind')] ? get('service_kind') : '';
  // ตัวกรองเทียมที่เปิดอยู่ (ถ้ามี) — ทีละตัวเท่านั้น เพราะมันใช้ช่อง dropdown ร่วมกัน
  const pseudo = PSEUDO_KEYS.find((key) => get(key) === 'yes') ?? '';
  const assignedTo = get('assigned_to');
  const year = /^\d{4}$/.test(get('year')) ? get('year') : '';
  // เดือนที่ไม่มีปีกำกับไม่มีความหมาย (พฤษภาคมของปีไหน?) — ตัดทิ้งตั้งแต่ตอนอ่าน
  const month = year && /^(0[1-9]|1[0-2])$/.test(get('month')) ? get('month') : '';
  const sort = SORTABLE[get('sort')] ? get('sort') : DEFAULTS.sort;
  const order = get('order') === 'asc' ? 'asc' : 'desc';
  const perPage = PER_PAGE_OPTIONS.includes(Number(get('per_page'))) ? get('per_page') : DEFAULTS.per_page;
  const page = Math.max(1, Number(get('page')) || 1);
  /* มือถือไม่มีแถบเลื่อนหน้า — โหลดหน้า 1 แล้วต่อท้ายไปเรื่อยๆ ตอนเลื่อนลง (useLoadMore) · จอกว้างตาม ?page= เหมือนเดิม */
  const mobile = useIsMobile();
  const effPage = mobile ? 1 : page;
  // เงื่อนไขของผลหน้า 1 ชุดล่าสุด — ใช้ขอหน้าถัดไปด้วยเงื่อนไขเดียวกันเป๊ะ
  const lastQuery = useRef({});
  // คำค้นของรอบก่อน — หน่วง 250ms เฉพาะตอนคำค้นเปลี่ยน (กำลังพิมพ์) เปิดหน้า/เปลี่ยนหน้า/เรียง/ตัวกรองยิงทันที
  const prevQ = useRef(q);
  const openId = params.get('open');
  // เปิดเคสจากหน้าเปิดเคสโดยเลือก "ส่งให้พาร์ทเนอร์" — เปิดตารางลงนัดให้เลยพร้อมเลือกบริษัทไว้
  const sendPartnerId = Number(params.get('partner')) || null;

  const filtered = Boolean(q || status || serviceKind || assignedTo || year || pseudo);

  /** เขียนค่าลง URL — ปริยาย replace เพื่อไม่ให้ทุกตัวอักษรที่พิมพ์กลายเป็นประวัติหนึ่งชั้น */
  const patch = (changes, { push = false } = {}) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value === '' || value == null || value === DEFAULTS[key]) next.delete(key);
      else next.set(key, value);
    }
    setParams(next, { replace: !push });
  };

  // เปลี่ยนตัวกรอง/การเรียง/จำนวนแถว แล้วต้องกลับไปหน้าแรกเสมอ ไม่งั้นอาจค้างอยู่หน้าที่ไม่มีข้อมูล
  // เปลี่ยนปีแล้วล้างเดือนทิ้ง — เดือนเดิมอาจไม่มีข้อมูลในปีใหม่
  const setFilter = (key, value) =>
    patch({ [key]: value, page: '1', ...(key === 'year' ? { month: '' } : null) });
  const sortBy = (s, o) => patch({ sort: s, order: o, page: '1' });
  const clearFilters = () =>
    patch({
      q: '', status: '', service_kind: '', assigned_to: '', year: '', month: '', page: '1',
      ...Object.fromEntries(PSEUDO_KEYS.map((key) => [key, ''])),
    });

  /* ช่องสถานะถือทั้งสถานะจริงและตัวกรองเทียม — เลือกอันใหม่แล้วต้องล้างอันเก่าทุกตัว
     ไม่งั้นพารามิเตอร์เก่าค้างใน URL แล้วกรองซ้อนกันแบบที่ dropdown แสดงไม่ได้ */
  const statusValue = pseudo || status;
  const setStatusFilter = (value) =>
    patch({
      status: PSEUDO_STATUS[value] ? '' : value,
      ...Object.fromEntries(PSEUDO_KEYS.map((key) => [key, key === value ? 'yes' : ''])),
      page: '1',
    });

  useEffect(() => {
    api.casePeriods().then(setPeriods).catch(() => {});
    api.assignableEmployees().then(setStaff).catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    // หน่วงเล็กน้อยระหว่างพิมพ์ค้นหา จะได้ไม่ยิง API ทุกตัวอักษร
    // เดิมหน่วงทุกครั้ง (รวมเปิดหน้าแรก/เปลี่ยนหน้า/เรียง) ทำให้ช้าเปล่าๆ 250ms — ตรวจความเร็ว 24 พ.ย. 2569
    const typing = q !== prevQ.current;
    prevQ.current = q;
    const timer = setTimeout(() => {
      const query = Object.fromEntries(
        Object.entries({
          q, status, service_kind: serviceKind, assigned_to: assignedTo, year, month,
          ...(pseudo ? { [pseudo]: 'yes' } : null),
          page: effPage, per_page: perPage, sort, order,
        }).filter(([, v]) => v !== '' && v != null),
      );

      api
        .listCases(query)
        .then((data) => {
          if (cancelled) return; // ผลของเงื่อนไขเก่าที่มาถึงช้ากว่า ต้องไม่ทับผลของเงื่อนไขปัจจุบัน
          lastQuery.current = query;
          setResult(data);
          setError(null); // สำเร็จแล้วต้องล้าง error ของรอบก่อน ไม่งั้นเน็ตสะดุดครั้งเดียวหน้าค้างเป็น error ตลอด
        })
        .catch((err) => !cancelled && setError(err.message))
        .finally(() => !cancelled && setLoading(false));
    }, typing ? 250 : 0);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q, status, serviceKind, assignedTo, pseudo, year, month, effPage, perPage, sort, order, reloadKey]);

  // popup ถูกปิดด้วยปุ่มย้อนกลับของเบราว์เซอร์ — ประวัติที่เรา push ไว้ถูกใช้ไปแล้ว ต้องล้างธงทิ้ง
  useEffect(() => {
    if (!openId) pushedOpen.current = false;
  }, [openId]);

  const openCase = (id) => {
    pushedOpen.current = true;
    patch({ open: id }, { push: true }); // push เพื่อให้ปุ่มย้อนกลับ/ปัดกลับบนมือถือ = ปิด popup
  };

  const closeCase = () => {
    // เปิดเองในหน้านี้ → ถอยประวัติกลับไปสถานะก่อนเปิด
    // เข้ามาจากลิงก์ที่มี ?open=... อยู่แล้ว → ถอยจะหลุดออกจากแอป จึงลบพารามิเตอร์ทิ้งแทน
    if (pushedOpen.current) {
      pushedOpen.current = false;
      navigate(-1);
    } else {
      patch({ open: '', partner: '' });
    }
  };

  const monthsOfYear = periods.find((p) => p.year === year)?.months ?? [];

  const fetchMore = useCallback((n) => api.listCases({ ...lastQuery.current, page: n }), []);

  const more = useLoadMore({ enabled: mobile, result, fetchPage: fetchMore, getKey: (r) => r.case_id });

  const rows = more.rows;
  const visibleIds = rows.map((c) => c.case_id);

  /* dropdown เรียงลำดับ (ผู้ใช้ขอ 10 พ.ย. 2569) — "ล่าสุด" = เคสที่เพิ่มเข้ามาใหม่สุดก่อน (ตามวันที่เปิดเคส ไม่ใช่รหัส)
     จอกว้าง: ขวาของหัวคอลัมน์สถานะ · มือถือ (หัวตารางถูกซ่อน): ในแผ่นตัวกรอง
     การเรียงที่ตั้งจากการกดหัวคอลัมน์ (บริการ / วันเริ่ม) ไม่มีในรายการ — โชว์เป็นตัวเลือก "ตามคอลัมน์" ไม่ให้ช่องว่างเปล่า */
  const sortValue = `${sort}:${order}`;
  /* ไม่มีคำว่า "เรียง" นำหน้าแล้ว (ผู้ใช้ขอ 11 พ.ย. 2569) — ไอคอนลูกศรขึ้น-ลงหน้าปุ่มบอกแทนว่าเป็นตัวเรียงลำดับ
     ชื่อสั้นโดยตั้งใจ: ปุ่มอยู่ในหัวคอลัมน์สถานะ (16% ของตาราง) คู่กับคำว่า "สถานะ" — ชื่อยาวแล้วปุ่มล้นขอบตาราง */
  /* หัวคอลัมน์รหัสเคสคือตัวเลือกนี้ (ผู้ใช้ขอ 16 พ.ย. 2569) — เหลือแค่ ใหม่สุด / เก่าสุด (เอาเรียงตามรหัสเคสออก วันเดียวกัน)
     ลิงก์เก่าที่ยังมี ?sort=case_id ใช้ได้ต่อ: ขึ้นเป็นบรรทัด "ตามคอลัมน์ รหัสเคส" + หัวแสดงลูกศร ▼/▲ */
  const SORT_PRESETS = [
    ['created_at:desc', 'ใหม่สุด'],
    ['created_at:asc', 'เก่าสุด'],
  ];
  const preset = SORT_PRESETS.find(([value]) => value === sortValue);
  const presetLabel = preset?.[1] ?? `ตามคอลัมน์${SORTABLE[sort].label === '#' ? '' : ` ${SORTABLE[sort].label}`}`;
  const sortOptions = (<>
    {SORT_PRESETS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    {!SORT_PRESETS.some(([value]) => value === sortValue) && <option value={sortValue}>{presetLabel}</option>}
  </>);
  // มือถือ (หัวตารางถูกซ่อน · โหมดการ์ด): ช่องเต็มแถวในแผ่นตัวกรอง
  const sortPicker = (
    <label className="sort-pick is-sheet" title="เรียงลำดับเคส">
      <svg className="sort-pick-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M7 20V4M3.5 7.5 7 4l3.5 3.5M17 4v16m-3.5-3.5L17 20l3.5-3.5" />
      </svg>
      <SearchSelect
        className="sort-pick-select"
        searchable={false}
        value={sortValue}
        onChange={(e) => sortBy(...e.target.value.split(':'))}
        aria-label="เรียงลำดับเคส"
      >
        {sortOptions}
      </SearchSelect>
    </label>
  );
  /* จอกว้าง: หัวคอลัมน์ "รหัสเคส" คือปุ่มสลับ ใหม่สุด ↔ เก่าสุด (ผู้ใช้ขอ 16 พ.ย. 2569 · กดแล้วเปลี่ยนเลย ไม่ใช่ dropdown)
     ใช้คอมโพเนนต์กลางร่วมกับหน้ารายการอื่น (NewestSortHead) · ลิงก์เก่า ?sort=case_id ยังนับว่าเรียงด้วยหัวนี้ */
  const headSortPicker = (
    <NewestSortHead label="รหัสเคส" column="created_at" legacy={['case_id']} sort={sort} order={order} onSort={sortBy} />
  );

  return (
    <PageRefresh onRefresh={() => setReloadKey((k) => k + 1)} busy={loading}>
      {/* ดีไซน์ v2 (23 พ.ย. 2569): หัวหน้า = ชื่อหน้า + จำนวนเคสตามตัวกรองตอนนี้ (ตัวเลขเดียวกับที่ server ส่งมากับรายการ)
          มือถือซ่อนทั้งหัว (ดีไซน์มือถือเริ่มที่แถบค้นหา) — h1 ยังอยู่ให้โปรแกรมอ่านหน้าจอ */}
      <header className="page-head ops-head case-head">
        <div>
          <h1>เคส</h1>
          {result && <p className="muted">ทั้งหมด {Number(result.pagination.total).toLocaleString('th-TH')} เคส{filtered ? ' (ตามตัวกรอง)' : ''}</p>}
        </div>
      </header>

      {/* แถบตัวกรอง + ตาราง อยู่ในการ์ดใบเดียวกัน (จอเล็กแยกกลับเป็นแถบตัวกรอง + การ์ดรายแถว — ดู .list-card) */}
      <div className="list-card ops-list case-list">
        {/* แถบค้นหา + ตัวกรอง — บนมือถือ dropdown ย้ายไปอยู่ในแผ่น "ตัวกรอง" (ดู FilterBar) */}
        <FilterBar
          search={(
            <input
              className="search search-compact"
              placeholder="ค้นหา รหัสเคส / แพ็คเกจ / ชื่อผู้รับบริการ / เบอร์โทร"
              value={q}
              onChange={(e) => setFilter('q', e.target.value)}
            />
          )}
          filtered={filtered}
          onClear={clearFilters}
          /* ปุ่มเปิดเคสอยู่ท้ายแถบตัวกรอง (ดันไปชิดขวา) — ใกล้รายการที่จะเพิ่มเข้าไป */
          action={<Link className="btn primary toolbar-action" to="/cases/new">+ เปิดเคสใหม่</Link>}
          actionIcon="case"
          filters={(<>
          <SearchSelect value={year} onChange={(e) => setFilter('year', e.target.value)} aria-label="ปี">
            <option value="">ทุกปี</option>
            {periods.map((p) => (
              <option key={p.year} value={p.year}>ปี {toBuddhistYear(p.year)} ({p.count})</option>
            ))}
          </SearchSelect>
          {/* เลือกเดือนไม่ได้จนกว่าจะเลือกปี — "พฤษภาคม" ของปีไหนไม่มีคำตอบ */}
          <SearchSelect
            value={month}
            onChange={(e) => setFilter('month', e.target.value)}
            disabled={!year}
            aria-label="เดือน"
            title={year ? undefined : 'เลือกปีก่อน'}
          >
            <option value="">{year ? 'ทั้งปี' : 'ทุกเดือน'}</option>
            {monthsOfYear.map((m) => (
              <option key={m.month} value={m.month}>{MONTH_LABELS[m.month]} ({m.count})</option>
            ))}
          </SearchSelect>
          <SearchSelect value={serviceKind} onChange={(e) => setFilter('service_kind', e.target.value)} aria-label="ประเภทบริการ">
            <option value="">ทุกบริการ</option>
            {Object.entries(SERVICE_KIND_LABELS).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </SearchSelect>
          <SearchSelect value={statusValue} onChange={(e) => setStatusFilter(e.target.value)} aria-label="สถานะ">
            <option value="">ทุกสถานะ</option>
            {/* สถานะตามวันที่ (รอเริ่ม/กำลังให้บริการ/รอยืนยันปิดเคส) แทนสถานะใน DB — ตรงกับป้ายในตาราง */}
            {Object.entries(CASE_STATUS_FILTER_LABELS).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
            {/* ไม่ใช่สถานะใน DB — ของค้างที่คิดจากข้อมูลอื่นของเคส (ดู PSEUDO_STATUS) */}
            {Object.entries(PSEUDO_STATUS).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </SearchSelect>
          {/* "เคสของคนนี้" เป็นคำถามที่ถามบ่อย — server รองรับ assigned_to อยู่แล้ว แค่ไม่เคยมีช่องให้เลือก */}
          <SearchSelect value={assignedTo} onChange={(e) => setFilter('assigned_to', e.target.value)} aria-label="พนักงานที่รับ">
            <option value="">พนักงานทุกคน</option>
            {/* เฉพาะพนักงาน front (คนที่รับเคสได้) — สาย back ไม่มีเคสให้กรอง · คนที่เลือกค้างอยู่ใน URL ยังโชว์ไว้ */}
            {staff.filter((e) => e.can_take_cases || e.employee_id === assignedTo).map((e) => (
              <option key={e.employee_id} value={e.employee_id}>
                {e.first_name} {e.last_name}
              </option>
            ))}
          </SearchSelect>
          {/* มือถือ: หัวตารางถูกซ่อน (โหมดการ์ด) กดเรียงที่หัวคอลัมน์ไม่ได้ — ให้เลือกการเรียงในแผ่นตัวกรองแทน */}
          {mobile && sortPicker}
          </>)}
        />

        {/* error เป็นแถบเหนือตาราง ไม่ทับทั้งหน้า — ตัวกรองที่ตั้งไว้ต้องไม่หายไปเพราะเน็ตสะดุด */}
        <ErrorBar message={error} onRetry={() => setReloadKey((k) => k + 1)} busy={loading} />

        {/* จอแคบ: ให้ตารางเลื่อนแนวนอนในกล่องของตัวเอง ไม่ดันทั้งหน้าให้เลื่อนตาม */}
        <div className="table-wrap">
          <table className="table table-cards table-2line table-indexed case-table">
            <colgroup>
              {/* จัดวางใหม่ (ผู้ใช้ขอ 20 พ.ย. 2569 "ช่องไฟเหลือเยอะ · ให้ข้อความขาดน้อยที่สุด")
                  เดิมทุกคอลัมน์เป็น % — จอกว้าง #/รหัสเคส/เบอร์โทร กินที่เปล่า ๆ เกือบ 500px ขณะที่บริการ/พนักงานโดน … ตัด
                  ตอนนี้: คอลัมน์ที่เนื้อหายาวคงที่ (ลำดับ · รหัสเคส · วันเริ่ม · ป้ายสถานะ) กว้างคงที่พอดีเนื้อหา
                  พนักงาน 22% (สองชื่อเต็มบรรทัด ตกบรรทัดได้) · บริการได้ที่เหลือทั้งหมด · เบอร์โทรรวมเข้าบรรทัดผู้รับบริการ (เคสส่วนใหญ่ไม่มีเบอร์ คอลัมน์เป็น — ทั้งแถบ)
                  สถานะ 10.5rem = ป้ายยาวสุด "ยังไม่จับคู่พนักงาน" (139px) + ช่องว่างสองข้าง
                  พนักงาน 22% → 13rem คงที่ ("ขยับแถบสถานะมาให้พอดี") — หลายคนขึ้นคนละบรรทัดแล้ว ชื่อเดียวยาวสุด ~180px
                  จอกว้าง 22% เหลือที่ว่างเกือบ 200px ระหว่างชื่อกับป้ายสถานะ ที่เหลือคืนให้คอลัมน์บริการ
                  13 → 10.75rem ("แบ่งช่องไฟระหว่าง column ให้เท่ากัน") — ชื่อยาวสุดที่เจอ ~142px + ช่องในสองข้าง
                  (แคบกว่านี้ชื่อยาวจะถูกตัดกลางคำ) · วันเริ่ม 8 → 8.75rem
                  วัดจริงที่จอ 1280/1366: ช่องว่าง วันเริ่ม→พนักงาน 63–74px · พนักงาน→สถานะ 67–82px (เดิม 52–62 กับ 106–119) */}
              <col style={{ width: '3.25rem' }} />
              <col style={{ width: '9.5rem' }} />
              <col />
              <col style={{ width: '8.75rem' }} />
              <col style={{ width: '10.75rem' }} />
              <col style={{ width: '10.5rem' }} />
            </colgroup>
            <thead>
              <tr>
                <th><SortHead column="created_at" {...SORTABLE.created_at} sort={sort} order={order} onSort={sortBy} /></th>
                <th>{headSortPicker}</th>
                <th><SortHead column="title" {...SORTABLE.title} sort={sort} order={order} onSort={sortBy} /></th>
                <th><SortHead column="start_date" {...SORTABLE.start_date} sort={sort} order={order} onSort={sortBy} /></th>
                <th>พนักงานที่รับ</th>
                <th>สถานะ</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c, i) => (
                <tr
                  key={c.case_id}
                  className="row-clickable"
                  tabIndex={0}
                  onClick={() => openCase(c.case_id)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      openCase(c.case_id);
                    }
                  }}
                >
                  {/* ลำดับนับต่อเนื่องข้ามหน้า — เป็นลำดับของ "รายการที่เห็นตอนนี้" ไม่ใช่เลขประจำตัว */}
                  <td className="row-index" data-label="ลำดับ">{(effPage - 1) * Number(perPage) + i + 1}</td>
                  <td className="mono link" data-label="รหัสเคส">{caseCode(c.case_id)}</td>
                  <td className="cell-stack cell-wrap" data-label="บริการ">
                    {/* สองสายบริการเก็บชื่อคนละคอลัมน์ — กายภาพมาก่อนเพราะเคสที่ผูกแพ็คเกจไว้จะไม่มีเรท Homecare */}
                    {/* รหัสแพ็คเกจ (20 พ.ย. 2569) — ค้นหาเคสด้วยรหัสได้ที่ช่องค้นหาด้านบน */}
                    {(c.physio_package_id ? c.physio_package_code : c.pkg_rate_code) && (
                      <span className="pkg-code">{c.physio_package_id ? c.physio_package_code : c.pkg_rate_code}</span>
                    )}
                    {c.physio_package_name ? (
                      <>{c.physio_package_name}
                        {packQtyText(c) && <span className="muted"> · {packQtyText(c)}</span>}
                        {c.physio_sessions && <span className="muted"> · {physioSessionsText(c)}</span>}</>
                    ) : c.format_name ? (
                      <>{c.format_name}{c.grade_name && <span className="muted"> · {c.grade_name}</span>}
                        {packQtyText(c) && <span className="muted"> · {packQtyText(c)}</span>}</>
                    ) : (
                      <span className="muted">ไม่ระบุบริการ</span>
                    )}
                    {/* server รุ่นเก่า (ไม่มี physio_addons) — ยังบอกแพ็กที่เก็บเงินรวมแบบเดิม */}
                    {!c.physio_addons && bundledPhysioText(c) && <span className="muted"> + {bundledPhysioText(c)}</span>}
                    {/* บรรทัดรองคือผู้รับบริการ (ผู้รับการดูแล) ไม่ใช่ผู้ว่าจ้าง — พนักงานจับคู่/ตามงานด้วยชื่อคนที่ไปดูแล */}
                    {/* เบอร์โทรต่อท้ายชื่อผู้รับบริการ (เดิมเป็นคอลัมน์ของตัวเอง) — stopPropagation กันกดเบอร์แล้วเปิด popup ตามไปด้วย */}
                    <span className="cell-sub">
                      {c.client_name}
                      {c.client_phone && (
                        <>{' · '}<a className="link mono" href={`tel:${c.client_phone}`} onClick={(e) => e.stopPropagation()}>{formatPhone(c.client_phone)}</a></>
                      )}
                    </span>
                    {/* แพ็กกายภาพเสริมของเคส Homecare นี้ — อยู่ในแถวเดียวกับเคสแม่ ไม่ขึ้นเป็นแถวแยก (ผู้ใช้ขอ 10 พ.ย. 2569)
                        ช่องนี้บอกแค่ "แพ็กอะไร ราคาเท่าไร" · คนรับอยู่คอลัมน์พนักงาน · สถานะอยู่คอลัมน์สถานะ (แต่ละอย่างอยู่ในคอลัมน์ของมัน)
                        (server ซ่อนแถวแพ็กเฉพาะเมื่อแถวแม่อยู่ในรายการเดียวกัน — ดู list() ใน cases/repo.js) */}
                    <AddonLines addons={c.physio_addons} />
                  </td>
                  <td data-label="เริ่ม / ค่าจ้าง">
                    {c.start_date ? formatDate(c.start_date) : <span className="muted">ยังไม่ระบุ</span>}
                    {totalFee(c) != null && <span className="cell-sub">{formatBaht(totalFee(c))}</span>}
                  </td>
                  <td className={`cell-wrap${c.assigned_name || c.partner_name || c.physio_addons?.some((a) => a.assigned_name) ? '' : ' is-blank'}`} data-label="พนักงานที่รับ">
                    {/* เคสหนึ่งมีพนักงานได้หลายคน — โชว์ทุกคน ไม่ใช่แค่คนที่ระบบอ้างเป็นตัวหลัก
                        รหัสพนักงานโชว์เฉพาะตอนมีคนเดียว ไม่งั้นแถวจะยาวจนอ่านชื่อไม่ทัน */}
                    {c.assigned_name ? (
                      <>
                        {/* หลายคน = คนละบรรทัด (ผู้ใช้ขอ 20 พ.ย. 2569) — เดิมต่อกันด้วย " · " แล้วชื่อขาดกลางบรรทัด
                            team_names มาจาก server เป็น string ต่อด้วย " · " (cases/repo.js) */}
                        {[c.assigned_name, ...(c.team_names ? c.team_names.split(' · ') : [])].map((n, i) => (
                          <span key={i} className="staff-name">{n}</span>
                        ))}
                        {c.assigned_to && !c.team_count && <span className="cell-sub mono">{c.assigned_to}</span>}
                      </>
                    ) : c.partner_name ? (
                      /* ส่งนัดให้พาร์ทเนอร์แล้ว (11 ธ.ค. 2569) — หัวหน้าบริษัทเลือกคนไปเอง */
                      <>
                        <span className="staff-name">{c.partner_name}</span>
                        <span className="cell-sub">ส่งให้พาร์ทเนอร์</span>
                      </>
                    ) : (
                      <span className="muted">—</span>
                    )}
                    {/* นักกายภาพของแพ็กเสริม — บรรทัดรองใต้คนดูแล Homecare (ยังไม่จับคู่ = ไม่ขึ้น · สถานะบอกอยู่แล้ว) */}
                    {c.physio_addons?.filter((a) => a.assigned_name).map((a) => (
                      <span key={a.case_id} className="cell-sub case-addon-staff">
                        <span className="case-addon-mini">กายภาพ</span> {a.assigned_name}
                      </span>
                    ))}
                  </td>
                  <td data-label="สถานะ">
                    {/* สถานะของเคส (Homecare) — สถานะของแพ็กกายภาพเสริมอยู่ท้ายบรรทัด "+ กายภาพ" ในช่องบริการ
                        ป้ายเป็นลูกตรงของ td — กฎโหมดการ์ดใช้ "td > .badge" ย้ายสถานะไปมุมขวาบนของการ์ด */}
                    <span className={`badge case-${caseStage(c).key}`}>{caseStage(c).label}</span>
                    {/* รายการ "ใกล้ครบกำหนด" มีไว้ถามลูกค้าว่าจะต่อไหม — ตอบว่าต่อแล้วกดต่อจากแถวนี้ได้เลย ไม่ต้องเปิดป๊อปอัปก่อน */}
                    {pseudo === 'ending_soon' && (
                      <Link
                        className="btn tiny row-renew"
                        to={`/cases/new?renew=${c.case_id}`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        ต่อเคส
                      </Link>
                    )}
                  </td>
                </tr>
              ))}

              {/* โหลดครั้งแรกยังไม่มีข้อมูลเลย — ต้องบอกว่ากำลังโหลด ไม่ใช่ปล่อยตารางว่างเงียบๆ
                  (ถ้ามีข้อมูลเก่าอยู่แล้ว คงไว้ให้อ่านต่อระหว่างโหลดรอบใหม่ ไม่ให้จอกระพริบ) */}
              {loading && rows.length === 0 && (
                <tr><td colSpan={6} className="empty">กำลังโหลด…</td></tr>
              )}

              {/* error มีแถบของตัวเองอยู่แล้ว — ไม่ต้องบอกซ้ำว่า "ไม่มีข้อมูล" ทั้งที่จริงๆ คือโหลดไม่สำเร็จ */}
              {!loading && !error && rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="empty">
                    {filtered ? (
                      <>
                        ไม่พบเคสที่ตรงกับเงื่อนไข{' '}
                        <button className="btn link-btn" onClick={clearFilters}>ล้างตัวกรอง</button>
                      </>
                    ) : (
                      <>
                        ยังไม่มีเคสในระบบ{' '}
                        <Link className="link" to="/cases/new">เปิดเคสแรก →</Link>
                      </>
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {/* แถบเลื่อนหน้าอยู่ท้ายการ์ด (การ์ดยืดเต็มจอ — อยู่นอกการ์ดจะถูกดันตกจอ) */}
        {/* มือถือ: รายการยาวต่อเนื่อง โหลดเพิ่มเองตอนเลื่อนใกล้ท้าย — แทนแถบเลื่อนหน้า (ผู้ใช้ขอ 6 พ.ย. 2569) */}
        {result && mobile && (
          <LoadMore hasMore={more.hasMore} loading={more.loading} error={more.error} onMore={more.loadMore} total={more.total} unit="เคส" />
        )}
        {result && !mobile && (
          <div className="pager">
            {/* มีหน้าเดียวก็ไม่ต้องมีปุ่มเลื่อนหน้าที่กดไม่ได้ — แต่ตัวเลือกจำนวนแถวยังต้องอยู่ */}
            {result.pagination.total_pages > 1 && (
              <>
                <button className="btn" disabled={page <= 1} onClick={() => patch({ page: String(page - 1) })}>
                  ก่อนหน้า
                </button>
                <span className="muted">
                  หน้า {result.pagination.page} / {result.pagination.total_pages}
                </span>
                <button
                  className="btn"
                  disabled={page >= result.pagination.total_pages}
                  onClick={() => patch({ page: String(page + 1) })}
                >
                  ถัดไป
                </button>
              </>
            )}

            <label className="per-page">
              แสดง
              <SearchSelect value={perPage} onChange={(e) => setFilter('per_page', e.target.value)}>
                {PER_PAGE_OPTIONS.map((n) => <option key={n} value={n}>{n}</option>)}
              </SearchSelect>
              ต่อหน้า
            </label>
          </div>
        )}
      </div>


      {openId && (
        <CaseModal
          caseId={openId}
          sendPartnerId={sendPartnerId}
          siblings={visibleIds}
          onNavigate={(id) => patch({ open: id, partner: '' })}
          onChanged={() => setReloadKey((k) => k + 1)}
          onClose={closeCase}
        />
      )}
    </PageRefresh>
  );
}
