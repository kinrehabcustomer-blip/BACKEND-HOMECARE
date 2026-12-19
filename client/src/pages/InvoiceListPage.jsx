import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useSearchParams } from 'react-router-dom';
import InvoiceModal from '../components/InvoiceModal.jsx';
import SortHead from '../components/SortHead.jsx';
import NewestSortHead from '../components/NewestSortHead.jsx';
import OfficeLink from '../components/OfficeLink.jsx';
import ErrorBar from '../components/ErrorBar.jsx';
import PageRefresh from '../components/PageRefresh.jsx';
import { api } from '../api.js';
import { INVOICE_STATUS_LABELS, SERVICE_KIND_LABELS, formatBaht, formatDate, caseStage, invoiceStatusLabel } from '../labels.js';
import { formatPhone } from '../lib/phone.js';
import { caseCode } from '../lib/patientCode.js';
import SearchSelect from '../components/SearchSelect.jsx';
import FilterBar from '../components/FilterBar.jsx';
import InvoiceExport from '../components/InvoiceExport.jsx';
import SalesTaxReport from '../components/SalesTaxReport.jsx';
import LineIcon from '../components/LineIcon.jsx';
import LoadMore from '../components/LoadMore.jsx';
import { useIsMobile } from '../lib/mobile.js';
import { useLoadMore } from '../lib/loadMore.js';
import { placeUnder } from '../lib/popover.js';

const PER_PAGE_OPTIONS = [20, 50, 100];

// คอลัมน์ที่กดเรียงได้ — ต้องตรงกับ enum ของ sort ฝั่ง server (invoices/schema.js)
const SORTABLE = {
  invoice_id: { label: 'เลขที่ใบ', hint: 'เรียงตามลำดับที่ออกใบ' },
  issue_date: { label: 'วันที่ออก', hint: 'เรียงตามวันที่ออกใบ' },
  total: { label: 'ยอดสุทธิ', hint: 'เรียงตามยอดเงิน' },
};

/* ตัวกรองที่คนใช้มองเป็น "สถานะ" แต่ไม่ใช่สถานะใน DB — คิดสดจากข้อมูลอื่นของใบ
   ทั้งสามตัวมีตัวกรองจริงฝั่ง server รออยู่ และสองตัวเป็นปลายทางของกระดิ่งแจ้งเตือน
   (เกณฑ์เขียนไว้ที่เดียวใน invoices/repo.js ก้อนเดียวกับที่กระดิ่งใช้นับ) */
const PSEUDO_STATUS = {
  pending_slip: 'มีสลิปรอตรวจ',
  overdue: 'เกินกำหนดชำระ',
  draft_stale: 'ใบร่างค้างเกิน 7 วัน',
  stale: 'ข้อมูลไม่ตรงกับเคส',
};
const PSEUDO_KEYS = Object.keys(PSEUDO_STATUS);

const DEFAULTS = { sort: 'invoice_id', order: 'desc', per_page: '20', page: '1' };

/**
 * ชื่อรายการที่เก็บในใบเป็น "<บริการ> — ผู้รับบริการ: <ชื่อ>" ซึ่งยาวเกินคอลัมน์เสมอ
 * แล้วโดน … ตัดกลางคำจนอ่านไม่ออกทั้งสองส่วน — ในตารางเอาแค่ชื่อบริการพอ
 * ชื่อผู้รับบริการยังดูได้จากเคสที่ลิงก์ไว้ใต้บรรทัด และข้อความเต็มอยู่ใน title (ชี้เมาส์ค้าง)
 * ส่วนบนใบที่พิมพ์ออกไปจริงยังใช้ข้อความเต็มเหมือนเดิม ไม่ได้ตัดอะไรทิ้ง
 */
const serviceHead = (s) => (s ?? '').replace(/\s+—\s+ผู้รับบริการ:.*$/, '');

export default function InvoiceListPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();

  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const [taxOpen, setTaxOpen] = useState(false); // กล่องรายงานภาษีขาย
  /* เคสที่ไม่มีใบแจ้งหนี้เหลืออยู่ (เผลอลบ / เคสเก่า) — ออกใบได้ตรงนี้เลย
     เดิมหน้านี้บอกให้ไปหน้าเคส ส่วนหน้าเคสบอกให้มาหน้านี้ วนกันโดยไม่มีปุ่มให้กดสักที่ */
  const [missing, setMissing] = useState([]);
  const [withExtras, setWithExtras] = useState([]); // เคสที่มีค่าใช้จ่ายเพิ่มเติมรอออกใบ
  const [issuing, setIssuing] = useState(null); // รหัสเคสที่กำลังออกใบ

  // เราเป็นคนเปิด popup เองหรือเปล่า — ใช้ตัดสินว่าตอนปิดควรถอยประวัติ (back) หรือลบพารามิเตอร์ทิ้ง
  const pushedOpen = useRef(false);

  /* สถานะของหน้าทั้งหมดอยู่ใน URL ที่เดียว — รีเฟรชแล้วยังอยู่ที่เดิม ส่งลิงก์ให้คนอื่นได้
     และปุ่มย้อนกลับของเบราว์เซอร์ปิด popup แทนที่จะเด้งออกจากหน้า */
  const get = (key) => params.get(key) ?? DEFAULTS[key] ?? '';
  const q = get('q');
  const status = INVOICE_STATUS_LABELS[get('status')] ? get('status') : '';
  // ตัวกรองเทียมที่เปิดอยู่ (ถ้ามี) — ทีละตัวเท่านั้น เพราะใช้ช่อง dropdown ร่วมกับสถานะ
  const pseudo = PSEUDO_KEYS.find((key) => get(key) === 'yes') ?? '';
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
  /* ใบยกเลิกลบไม่ได้ (เลขที่เอกสารต้องต่อเนื่อง) จึงซ่อนจากรายการเป็นค่าเริ่มต้น
     เลือกสถานะ "ยกเลิก" ตรง ๆ หรือติ๊กแสดง ก็ยังเห็นครบ (แผนแก้ระบบการเงิน L3) */
  const showCancelled = get('show_cancelled') === 'yes';
  // ประเภทบริการของเคสต้นทาง (Homecare / กายภาพบำบัด) — ค่าเดียวกับตัวกรองหน้าเคส
  const serviceKind = SERVICE_KIND_LABELS[get('service_kind')] ? get('service_kind') : '';

  const filtered = Boolean(q || status || pseudo || serviceKind);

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
  const setFilter = (key, value) => patch({ [key]: value, page: '1' });
  const sortBy = (s, o) => patch({ sort: s, order: o, page: '1' });
  const clearFilters = () =>
    patch({ q: '', status: '', service_kind: '', page: '1', ...Object.fromEntries(PSEUDO_KEYS.map((k) => [k, ''])) });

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
    let cancelled = false;
    setLoading(true);

    const query = Object.fromEntries(
      Object.entries({
        q, status, service_kind: serviceKind, ...(pseudo ? { [pseudo]: 'yes' } : null), page: effPage, per_page: perPage, sort, order,
        hide_cancelled: showCancelled ? '' : 'yes',
      })
        .filter(([, v]) => v !== '' && v != null),
    );

    // หน่วงเล็กน้อยระหว่างพิมพ์ค้นหา จะได้ไม่ยิง API ทุกตัวอักษร
    // เดิมหน่วงทุกครั้ง (รวมเปิดหน้าแรก/เปลี่ยนหน้า/เรียง) ทำให้ช้าเปล่าๆ 250ms — ตรวจความเร็ว 24 พ.ย. 2569
    const typing = q !== prevQ.current;
    prevQ.current = q;
    const timer = setTimeout(() => {
      api
        .listInvoices(query)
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
  }, [q, status, serviceKind, pseudo, effPage, perPage, sort, order, showCancelled, reloadKey]);

  // โหลดใหม่พร้อมรายการทุกครั้ง (reloadKey) — ลบใบใน popup แล้วเคสต้องโผล่ที่นี่ทันที
  useEffect(() => {
    api.casesWithoutInvoice().then(setMissing).catch(() => setMissing([]));
    api.casesWithExtras().then(setWithExtras).catch(() => setWithExtras([]));
  }, [reloadKey]);

  /** ออกใบค่าใช้จ่ายเพิ่มเติมของเคส (ใบใหม่แยกจากใบแพ็คเกจ) แล้วเปิดใบร่างให้ตรวจก่อนกดออกใบ */
  async function issueExtrasFor(caseId) {
    setIssuing(caseId);
    setError(null);
    try {
      const created = await api.createExtrasInvoice(caseId);
      openInvoice(created.invoice_id);
    } catch (err) {
      setError(err.message);
    } finally {
      setReloadKey((k) => k + 1);
      setIssuing(null);
    }
  }

  /** ออกใบร่างจากเคส แล้วเปิดใบให้เลือกวิธีเก็บเงินต่อ · มีใบร่างอยู่แล้ว (server ตอบ 409) = เปิดใบนั้นแทน */
  async function issueFor(caseId) {
    setIssuing(caseId);
    setError(null);
    try {
      const created = await api.createInvoice({ case_id: caseId });
      setReloadKey((k) => k + 1);
      openInvoice(created.invoice_id);
    } catch (err) {
      const existing = err.details?.existing_invoice_id;
      if (existing) openInvoice(existing);
      else setError(err.message);
      setReloadKey((k) => k + 1);
    } finally {
      setIssuing(null);
    }
  }

  // popup ถูกปิดด้วยปุ่มย้อนกลับของเบราว์เซอร์ — ประวัติที่เรา push ไว้ถูกใช้ไปแล้ว ต้องล้างธงทิ้ง
  useEffect(() => {
    if (!openId) pushedOpen.current = false;
  }, [openId]);

  const openInvoice = (id) => {
    pushedOpen.current = true;
    patch({ open: id }, { push: true }); // push เพื่อให้ปุ่มย้อนกลับ/ปัดกลับบนมือถือ = ปิด popup
  };

  const closeInvoice = () => {
    // เปิดเองในหน้านี้ → ถอยประวัติกลับไปสถานะก่อนเปิด
    // เข้ามาจากลิงก์ที่มี ?open=... อยู่แล้ว → ถอยจะหลุดออกจากแอป จึงลบพารามิเตอร์ทิ้งแทน
    if (pushedOpen.current) {
      pushedOpen.current = false;
      navigate(-1);
    } else {
      patch({ open: '' });
    }
  };

  const fetchMore = useCallback((n) => api.listInvoices({ ...lastQuery.current, page: n }), []);

  const more = useLoadMore({ enabled: mobile, result, fetchPage: fetchMore, getKey: (r) => r.invoice_id });

  const rows = more.rows;
  const visibleIds = rows.map((v) => v.invoice_id);

  // ตัวกรองของไฟล์ CSV = ตัวกรองของตารางตอนนี้ (ไม่รวมหน้า/การเรียง — ไฟล์เรียงตามวันที่ออกเสมอ)
  const exportFilters = Object.fromEntries(
    Object.entries({
      q, status, service_kind: serviceKind, ...(pseudo ? { [pseudo]: 'yes' } : null),
      hide_cancelled: showCancelled ? '' : 'yes',
    }).filter(([, v]) => v !== '' && v != null),
  );
  const activeFilters = [
    serviceKind && SERVICE_KIND_LABELS[serviceKind],
    (pseudo && PSEUDO_STATUS[pseudo]) || (status && INVOICE_STATUS_LABELS[status]),
    q && `คำค้น “${q}”`,
  ].filter(Boolean).join(' · ');
  const cancelledNote = showCancelled || status === 'cancelled' ? ' · รวมใบยกเลิก' : ' · ไม่รวมใบยกเลิก';
  const exportNote = activeFilters
    ? `ตามตัวกรองที่เลือกอยู่: ${activeFilters}${cancelledNote}`
    : `ทุกบริการ ทุกสถานะ${cancelledNote}`;

  return (
    <PageRefresh onRefresh={() => setReloadKey((k) => k + 1)} busy={loading}>
      {/* ดีไซน์ v2 (23 พ.ย. 2569): หัวหน้า = ชื่อหน้า + จำนวนใบตามตัวกรองตอนนี้ (ตัวเลขที่ server ส่งมากับรายการ)
          ปุ่ม CSV / รอออกใบ ยังเป็นตัวเดิมในแถบตัวกรอง — จอคอมยกขึ้นไปวางมุมขวาของหัว (CSS · v2/admin-ops.css) */}
      <header className="page-head ops-head inv-head has-ico ph-invoices">
        <div>
          <h1>ใบแจ้งหนี้</h1>
          <p className="muted">
            {result && <>ทั้งหมด {Number(result.pagination.total).toLocaleString('th-TH')} ใบ · </>}ระบบออกใบร่างให้เองเมื่อเปิดเคส
          </p>
        </div>
      </header>

      {/* แถบตัวกรอง + ตาราง อยู่ในการ์ดใบเดียวกัน (เหมือนหน้ารายการอื่น — ดู .list-card) */}
      <div className="list-card ops-card inv-list">
        {/* แถบค้นหา + ตัวกรอง — บนมือถือ dropdown ย้ายไปอยู่ในแผ่น "ตัวกรอง" (ดู FilterBar) */}
        <FilterBar
          search={<input
            className="search search-compact"
            placeholder="ค้นหา เลขที่ใบ / ชื่อผู้รับบริการ / ผู้จ่าย / รหัสเคส"
            value={q}
            onChange={(e) => setFilter('q', e.target.value)}
          />}
          filters={(<>
          <SearchSelect value={serviceKind} onChange={(e) => setFilter('service_kind', e.target.value)} aria-label="ประเภทบริการ">
            <option value="">ทุกบริการ</option>
            {Object.entries(SERVICE_KIND_LABELS).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </SearchSelect>
          <SearchSelect value={statusValue} onChange={(e) => setStatusFilter(e.target.value)} aria-label="สถานะ">
            <option value="">ทุกสถานะ</option>
            {Object.entries(INVOICE_STATUS_LABELS).map(([v, l]) => (
              <option key={v} value={v}>{l}</option>
            ))}
            {/* ไม่ใช่สถานะใน DB — คิดสดจากข้อมูลอื่นของใบ แต่คนใช้มองเป็นสถานะหนึ่ง */}
            {Object.entries(PSEUDO_STATUS).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </SearchSelect>
          </>)}
          filtered={filtered}
          onClear={clearFilters}
          /* งานรอออกใบ (เคสที่ยังไม่มีใบ + ค่าใช้จ่ายเพิ่มเติม) — ปุ่มแจ้งเตือนท้ายแถบ กดแล้วกางรายการ
             เดิมเป็นการ์ดสองใบใต้ตาราง กินที่แสดงตาราง (ผู้ใช้ขอย้าย 6 พ.ย. 2569) */
          extra={(<>
            {/* รายงานภาษีขายรายเดือน (ผู้ใช้ขอ 24 พ.ย. 2569) — ดูก่อนพิมพ์ในกล่อง แล้วพิมพ์ / บันทึก PDF
                อยู่ในการ์ดท้ายแถบตัวกรอง (ผู้ใช้ขอย้ายจากหัวหน้า 24 พ.ย. 2569) · มือถือย่อเหลือ "ภาษีขาย" */}
            <button type="button" className="btn inv-tax-btn" onClick={() => setTaxOpen(true)}>
              <LineIcon name="printer" className="btn-ico" /><span><span className="inv-tax-pre">รายงาน</span>ภาษีขาย</span>
            </button>
            {/* ดาวน์โหลด CSV รายวัน/สัปดาห์/เดือน — ใช้ตัวกรองชุดเดียวกับตาราง (ผู้ใช้ขอ 6 พ.ย. 2569) */}
            <InvoiceExport filters={exportFilters} filterNote={exportNote} />
            <InvoiceTodo
              missing={missing}
              withExtras={withExtras}
              issuing={issuing}
              onIssue={issueFor}
              onIssueExtras={issueExtrasFor}
            />
          </>)}
        />

        {/* error เป็นแถบเหนือตาราง ไม่ทับทั้งหน้า — คำค้นที่พิมพ์ไว้ต้องไม่หายไปเพราะเน็ตสะดุด */}
        <ErrorBar message={error} onRetry={() => setReloadKey((k) => k + 1)} busy={loading} />

        <div className="table-wrap">
          <table className="table table-cards table-2line table-indexed">
            <colgroup>
              {/* เลขที่ใบต้องกว้างพอสำหรับ "HC-IV6909010001" (15 ตัว) + ป้ายไม่ตรงกับเคส และสถานะพอสำหรับป้ายเต็มก้อน
                  ที่ยืมมาคือชื่อผู้จ่ายกับรายการ ซึ่งเป็นข้อความอิสระ ตัดท้ายได้ตามออกแบบ */}
              <col style={{ width: '5%' }} />
              <col style={{ width: '18%' }} />
              <col style={{ width: '17%' }} />
              <col style={{ width: '20%' }} />
              <col style={{ width: '14%' }} />
              <col style={{ width: '11%' }} />
              <col style={{ width: '15%' }} />
            </colgroup>
            <thead>
              <tr>
                <th>#</th>
                <th><NewestSortHead column="invoice_id" label={SORTABLE.invoice_id.label} sort={sort} order={order} onSort={sortBy} /></th>
                <th>ผู้รับบริการ / เบอร์</th>
                <th className="cell-text">รายการ / เคส</th>
                <th><SortHead column="issue_date" {...SORTABLE.issue_date} sort={sort} order={order} onSort={sortBy} /></th>
                <th><SortHead column="total" {...SORTABLE.total} sort={sort} order={order} onSort={sortBy} /></th>
                <th>สถานะ</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((v, i) => (
                <tr
                  key={v.invoice_id}
                  className="row-clickable"
                  tabIndex={0}
                  onClick={() => openInvoice(v.invoice_id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      openInvoice(v.invoice_id);
                    }
                  }}
                >
                  {/* ลำดับนับต่อเนื่องข้ามหน้า — เป็นลำดับของ "รายการที่เห็นตอนนี้" ไม่ใช่เลขที่เอกสาร */}
                  <td className="row-index" data-label="ลำดับ">{(effPage - 1) * Number(perPage) + i + 1}</td>
                  <td className="mono link" data-label="เลขที่ใบ">
                    {v.invoice_id}
                    {/* ใบไม่ตรงกับข้อมูลเคสแล้ว — เดิมรู้ได้ต่อเมื่อเปิดใบขึ้นมาดู ต้องเห็นตั้งแต่ในรายการ

                        บอกให้ตรงว่าไม่ตรงเรื่องอะไร — server แยก fee_stale / payer_stale มาให้อยู่แล้ว
                        และ popup เคสก็ใช้ความต่างนี้อยู่ ("ผู้จ่ายในใบไม่ตรง" vs "ไม่ตรงกับค่าจ้างเคส")
                        หน้ารายการเคยทิ้งไปเหลือ "ไม่ตรงกับเคส" กลางๆ ซึ่งต้องเปิดใบดูอยู่ดีว่าเรื่องอะไร

                        ใบที่ยกเลิกแล้วไม่ต้องเตือน ไม่มีใครต้องไปรีเฟรชมัน (เกณฑ์เดียวกับอีกสองที่) */}
                    {/* แพ็กกายภาพในใบถูกยกเลิกแล้ว ยังไม่ได้ลดหนี้/คืนเงิน — คนละเรื่องกับ "ไม่ตรง" ทางแก้คือใบลดหนี้ */}
                    {v.bundle_stale && v.status !== 'cancelled' && (
                      <span className="stale-flag" title="แพ็กกายภาพในใบนี้ถูกยกเลิกแล้ว — ออกใบลดหนี้/คืนเงิน">
                        แพ็กกายภาพถูกยกเลิก
                      </span>
                    )}
                    {v.is_stale && (v.fee_stale || v.payer_stale || v.service_stale) && v.status !== 'cancelled' && (
                      <span className="stale-flag" title="ข้อมูลในใบไม่ตรงกับเคสแล้ว — เปิดใบแล้วกด “รีเฟรชจากเคส”">
                        {[
                          v.service_stale && 'แพ็คเกจ',
                          v.fee_stale && 'ยอด',
                          v.payer_stale && 'ผู้จ่าย',
                        ].filter(Boolean).join('/')}ไม่ตรง
                      </span>
                    )}
                    {/* เคสต้นทางถูกยกเลิกแล้วแต่ใบยังเปิดค้าง — คนตามเก็บเงินเห็นแต่ยอดค้าง
                        ไม่มีอะไรบอกว่าลูกค้ายกเลิกบริการไปแล้ว แล้วโทรไปทวงผิดคน (ตรวจรอบ 13) */}
                    {v.case_cancelled && (
                      <span className="stale-flag case-cancelled-flag" title="เคสของใบนี้ถูกยกเลิกแล้ว — ตรวจก่อนว่ายังต้องเก็บเงินใบนี้อยู่ไหม">
                        เคสยกเลิกแล้ว
                      </span>
                    )}
                  </td>
                  {/* ชื่อผู้รับบริการของเคส (คนที่ทีมรู้จักและใช้เรียกเคส) — เคสที่ยังไม่รู้ชื่อผู้รับบริการใช้ชื่อผู้จ่ายแทน
                      ผู้จ่ายตัวจริงยังอยู่ในใบแจ้งหนี้ (หัวใบ/ช่องลงนาม) ไม่ได้หายไปไหน */}
                  <td data-label="ผู้รับบริการ" title={v.patient_name || v.bill_to_name || undefined}>
                    {v.patient_name || v.bill_to_name}
                    {v.contact_phone && (
                      <span className="cell-sub">
                        {/* stopPropagation กันไม่ให้การกดเบอร์เปิด popup ตามไปด้วย */}
                        <a className="link mono" href={`tel:${v.contact_phone}`} onClick={(e) => e.stopPropagation()}>
                          {formatPhone(v.contact_phone)}
                        </a>
                      </span>
                    )}
                  </td>
                  {/* รายละเอียดบริการเป็นข้อความอิสระ ยาวเกินคอลัมน์เสมอและถูก … ตัดท้าย
                      บนมือถือมันตัดบรรทัดจึงอ่านได้ครบ แต่บน PC ที่บังคับบรรทัดเดียวจะอ่านต่อไม่ได้เลย
                      title ให้ชี้เมาส์ค้างแล้วเห็นข้อความเต็ม — เป็นทางอ่านที่มีเฉพาะบน PC อยู่แล้ว */}
                  <td className="cell-text cell-stack" data-label="รายการ" title={v.service_description || undefined}>
                    {serviceHead(v.service_description)}
                    {v.case_id && (
                      <span className="cell-sub">
                        <OfficeLink className="link mono" to={`/cases?open=${v.case_id}`} onClick={(e) => e.stopPropagation()}>
                          {caseCode(v.case_id)}
                        </OfficeLink>
                      </span>
                    )}
                  </td>
                  <td data-label="วันที่ออก">
                    {formatDate(v.issue_date)}
                    {v.due_date && <span className="cell-sub">ครบกำหนด {formatDate(v.due_date)}</span>}
                  </td>
                  <td data-label="ยอดสุทธิ">{formatBaht(v.net_total ?? v.total)}</td>
                  <td data-label="สถานะ">
                    {/* ป้ายสลิปรอตรวจซ้อนเป็นบรรทัดที่สองใต้สถานะ — เดิมอยู่บรรทัดเดียวกันแล้วโดนตัดเป็น "…"
                        เพราะเซลล์ตารางไม่ตัดบรรทัด (คอลัมน์สถานะแคบ ป้ายสองอันวางคู่กันไม่พอ) */}
                    <span className="status-stack">
                      <span className={`badge invoice-${v.is_overdue ? 'overdue' : v.status}`}>
                        {v.is_overdue ? 'เกินกำหนด' : invoiceStatusLabel(v)}
                      </span>
                      {Number(v.pending_slip_count) > 0 && (
                        <span className="badge pending-slip-badge">สลิปรอตรวจ {v.pending_slip_count}</span>
                      )}
                    </span>
                  </td>
                </tr>
              ))}

              {/* โหลดครั้งแรกยังไม่มีข้อมูลเลย — ต้องบอกว่ากำลังโหลด ไม่ใช่ปล่อยตารางว่างเงียบๆ
                  (ถ้ามีข้อมูลเก่าอยู่แล้ว คงไว้ให้อ่านต่อระหว่างโหลดรอบใหม่ ไม่ให้จอกระพริบ) */}
              {loading && rows.length === 0 && (
                <tr><td colSpan={7} className="empty">กำลังโหลด…</td></tr>
              )}

              {/* error มีแถบของตัวเองอยู่แล้ว — ไม่ต้องบอกซ้ำว่า "ไม่มีข้อมูล" ทั้งที่จริงๆ คือโหลดไม่สำเร็จ */}
              {!loading && !error && rows.length === 0 && (
                <tr>
                  <td colSpan={7} className="empty">
                    {filtered ? (
                      <>
                        ไม่พบใบแจ้งหนี้ที่ตรงกับเงื่อนไข{' '}
                        <button className="btn link-btn" onClick={clearFilters}>ล้างตัวกรอง</button>
                      </>
                    ) : (
                      <>
                        ยังไม่มีใบแจ้งหนี้
                        {missing.length > 0
                          ? ' — กด "ออกใบแจ้งหนี้" ที่เคสด้านล่าง'
                          : ' — ระบบออกใบร่างให้เองเมื่อเปิดเคส'}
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
          <LoadMore hasMore={more.hasMore} loading={more.loading} error={more.error} onMore={more.loadMore} total={more.total} unit="ใบ" />
        )}
        {result && (
          <div className="pager">
            {/* มีหน้าเดียวก็ไม่ต้องมีปุ่มเลื่อนหน้าที่กดไม่ได้ — แต่ตัวเลือกจำนวนแถวยังต้องอยู่ */}
            {!mobile && result.pagination.total_pages > 1 && (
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

            {/* แสดงใบที่ยกเลิก — ย้ายจากแถบตัวกรองมาแถบล่าง (ผู้ใช้ขอ 6 พ.ย. 2569) อยู่คู่ตัวเลือกจำนวนแถว
                ซ่อนตอนเลือกสถานะ "ยกเลิก" ตรง ๆ เพราะตอนนั้นเห็นใบยกเลิกอยู่แล้ว */}
            {status !== 'cancelled' && (
              <label className="check-inline pager-check">
                <input
                  type="checkbox"
                  checked={showCancelled}
                  onChange={(e) => setFilter('show_cancelled', e.target.checked ? 'yes' : '')}
                />
                แสดงใบที่ยกเลิก
              </label>
            )}
            {!mobile && (
              <label className="per-page">
                แสดง
                <SearchSelect value={perPage} onChange={(e) => setFilter('per_page', e.target.value)}>
                  {PER_PAGE_OPTIONS.map((n) => <option key={n} value={n}>{n}</option>)}
                </SearchSelect>
                ต่อหน้า
              </label>
            )}
          </div>
        )}
      </div>


      {openId && (
        <InvoiceModal
          invoiceId={openId}
          siblings={visibleIds}
          onNavigate={(id) => patch({ open: id })}
          onChanged={() => setReloadKey((k) => k + 1)}
          onReissued={(newId) => patch({ open: newId })}
          onClose={closeInvoice}
        />
      )}
      {/* กล่องรายงานภาษีขาย — วางท้ายหน้า ห้ามวางคั่นระหว่างหัวหน้ากับการ์ดรายการ:
          ปุ่ม CSV / รอออกใบ / รายงานภาษีขาย จัดตำแหน่งด้วย .page-head.inv-head + .inv-list (ผู้ใช้แจ้งปุ่มเพี้ยนตอนเปิดกล่อง 24 พ.ย. 2569) */}
      {taxOpen && <SalesTaxReport onClose={() => setTaxOpen(false)} />}
    </PageRefresh>
  );
}

/**
 * งานรอออกใบ — ปุ่มกระดิ่งท้ายแถบตัวกรอง + แผงรายการที่กางลงมา
 * แผงถูก portal ไปที่ body และวางแบบ fixed ใต้ปุ่ม เพราะการ์ดรายการตัดของที่ล้นขอบ (ตารางล็อกพอดีจอ)
 * ไม่มีงานค้าง = ไม่แสดงปุ่มเลย
 */
function InvoiceTodo({ missing, withExtras, issuing, onIssue, onIssueExtras }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const btnRef = useRef(null);
  const panelRef = useRef(null);
  const count = missing.length + withExtras.length;

  useEffect(() => {
    if (!open) return undefined;
    const place = () => {
      const r = btnRef.current?.getBoundingClientRect();
      if (r) setPos(placeUnder(r));
    };
    place();
    const onDown = (e) => {
      if (!panelRef.current?.contains(e.target) && !btnRef.current?.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', place);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', place);
    };
  }, [open]);

  // งานหมดแล้ว (ออกใบครบ) — ปิดแผงเอง
  useEffect(() => { if (count === 0) setOpen(false); }, [count]);

  if (count === 0) return null;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`btn todo-btn${open ? ' is-open' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
      >
        <svg className="btn-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.7 21a2 2 0 0 1-3.4 0" />
        </svg>
        รอออกใบ
        <span className="todo-count">{count}</span>
      </button>
      {open && pos && createPortal(
        <div
          ref={panelRef}
          className="todo-panel inv-todo-panel"
          role="dialog"
          aria-label="งานรอออกใบแจ้งหนี้"
          style={pos}
        >
          {missing.length > 0 && (
            <section>
              <h3>เคสที่ยังไม่มีใบแจ้งหนี้ <span className="todo-sub-count">{missing.length}</span></h3>
              {missing.map((c) => (
                <div className="todo-row" key={c.case_id}>
                  <div className="todo-row-text">
                    <strong>{c.client_name ?? c.title}</strong>
                    <span className="muted">
                      <OfficeLink className="link mono" to={`/cases?open=${c.case_id}`}>{caseCode(c.case_id)}</OfficeLink>
                      {' · '}{caseStage(c).label}
                    </span>
                  </div>
                  {/* ดีไซน์ v2: ยอดแยกออกมาชิดขวาหน้าปุ่ม (เดิมต่อท้ายบรรทัดรอง) */}
                  <span className={`todo-row-amount${c.fee != null ? '' : ' is-empty'}`}>
                    {c.fee != null ? formatBaht(c.fee) : 'ยังไม่ระบุค่าบริการ'}
                  </span>
                  <button className="btn tiny todo-issue" disabled={issuing != null} onClick={() => onIssue(c.case_id)}>
                    {issuing === c.case_id ? 'กำลังออกใบ…' : 'ออกใบ'}
                  </button>
                </div>
              ))}
            </section>
          )}
          {withExtras.length > 0 && (
            <section>
              <h3>ค่าใช้จ่ายเพิ่มเติมที่ยังไม่ได้ออกใบ <span className="todo-sub-count">{withExtras.length}</span></h3>
              {withExtras.map((c) => (
                <div className="todo-row" key={c.case_id}>
                  <div className="todo-row-text">
                    <strong>{c.client_name ?? c.title}</strong>
                    <span className="muted">
                      <OfficeLink className="link mono" to={`/cases?open=${c.case_id}`}>{caseCode(c.case_id)}</OfficeLink>
                      {' · '}{c.items.map((a) => a.name).join(', ')}
                    </span>
                  </div>
                  <span className="todo-row-amount">{formatBaht(c.total)}</span>
                  <button className="btn tiny todo-issue" disabled={issuing != null} onClick={() => onIssueExtras(c.case_id)}>
                    {issuing === c.case_id ? 'กำลังออกใบ…' : 'ออกใบเพิ่มเติม'}
                  </button>
                </div>
              ))}
            </section>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
