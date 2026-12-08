import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { base44 } from '@/api/base44Client';
import { parseBvaWorkbook } from '@/lib/bvaParser';
import { validateBva } from '@/lib/bvaValidation';
import { planBvaImport, importTarget, importIntent, groupMapFromLines, carriedGroupMap } from '@/lib/bvaImport';
import { changeSummary, planRecords, previousCorrections } from '@/lib/bvaChangeSummary';
import ImportChangeSummary from '@/components/admin/ImportChangeSummary';
import {
  applyCorrections,
  overridesFromCorrections,
  groupMapFromCorrections,
  periodWriteWithCorrections,
  makeCorrection,
  correctionKey,
  WARNING_SOURCE_PATHS,
} from '@/lib/bvaCorrections';
import { periodTransition } from '@/lib/periodTransition';
import { usePeriodContext } from '@/lib/usePeriod';
import { monthStates, isSuperseded, isDiscarded, isRevision, versionLabel } from '../../../base44/shared/periodVersions.ts';
import { groupByCause, explain } from '../../../base44/shared/checklistCore.ts';
import { CauseList } from '@/components/admin/PublicationReview';
import { fmtCurrency, fmtPct } from '@/lib/finance';
import BvaCorrectionsPanel from '@/components/admin/BvaCorrectionsPanel';
import { SourceValueControl } from '@/components/admin/BvaCorrectionCards';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { FileSpreadsheet, Loader2, AlertTriangle, CheckCircle2 } from 'lucide-react';

// The shared Label is an untyped forwardRef component; this typed wrapper
// states the props passed below so the typecheck verifies them.
/** @param {React.LabelHTMLAttributes<HTMLLabelElement>} props */
const CaptionLabel = (props) => <Label {...props} />;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// A missing figure is shown as missing, never as $0.00.
const money = (v) => (v == null ? 'Missing in workbook' : fmtCurrency(v));

// Pace warnings carry percentage points, not dollars.
const warnValue = (w, v) => (v == null ? '—' : w.code === 'pace_proxy_divergence' ? `${Number(v).toFixed(2)}%` : fmtCurrency(v));

function Line({ label, value, sub = null }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1 text-sm">
      <span className="text-stone-500">{label}</span>
      <span className="tabular-nums">{value}{sub ? <span className="ml-2 text-xs text-stone-400">{sub}</span> : null}</span>
    </div>
  );
}

export default function BvaImportCenter() {
  const periodCtx = usePeriodContext();
  // The month picker and the other Admin tabs follow what was just imported.
  const refreshPeriods = async (id) => {
    try {
      await periodCtx?.reload?.();
      if (id) periodCtx?.setPeriodId?.(id);
    } catch {
      // the import itself succeeded; a page reload shows it
    }
  };
  const [params, setParams] = useSearchParams();
  const [file, setFile] = useState(null);
  const [parsed, setParsed] = useState(null);
  const [confirm, setConfirm] = useState({ month: '', year: '', cutoffDate: '' });
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState([]);
  const [applied, setApplied] = useState(null); // { periodId }
  const [blockers, setBlockers] = useState([]); // refusals returned by the server-side gate
  const [previous, setPrevious] = useState(null); // latest earlier validated period: what to expect
  // The previous period could not be loaded: its checks did not run, which
  // blocks finalizing (never silently skipped). previousAttempt drives Retry.
  const [previousError, setPreviousError] = useState(false);
  const [previousAttempt, setPreviousAttempt] = useState(0);
  const [drafts, setDrafts] = useState([]); // existing draft periods that can be opened and corrected
  const [corrections, setCorrections] = useState([]); // adjustments layer, persisted to the draft
  const [matched, setMatched] = useState(null); // the existing period this import targets (may be null)
  // Draft revisions: the version the admin chose to import into (null: the
  // month's default -- its open revision, or its only editable version).
  const [targetId, setTargetId] = useState(null);
  const [targetInfo, setTargetInfo] = useState(null); // importTarget() result for the confirmed month
  const [savedGroupMap, setSavedGroupMap] = useState({}); // confirmed group mappings from the draft's saved lines
  // Confirmed watch-list groups of the previous month's report, for rows whose
  // code and category name are unchanged (bvaImport.carriedGroupMap).
  const [carried, setCarried] = useState({ map: {}, from: null });
  const [serverReview, setServerReview] = useState(null); // the server's grouped review of the applied draft
  // Updated-BVA workflow: what this upload will do, and what it is compared with.
  const [fromFile, setFromFile] = useState(false); // a newly uploaded workbook (not a reopened draft)
  const [intent, setIntent] = useState(null); // importIntent(): create / update / correct / continue / blocked
  const [compareWith, setCompareWith] = useState(null); // { label, records, revisionRecords }
  const [prevCorr, setPrevCorr] = useState(null); // corrections of the replaced/updated version not carried over
  const [note, setNote] = useState('');
  const [reviewAttempt, setReviewAttempt] = useState(0);
  const [me, setMe] = useState(null);
  const [saveState, setSaveState] = useState('idle');
  const lastPersistedRef = useRef('');
  const by = me?.email || me?.full_name || '';

  const addLog = (l) => setLog((x) => [...x, l]);

  const setSaveCorrection = (spec) =>
    setCorrections((prev) => {
      const key = `${spec.kind}:${spec.path || spec.target || ''}`;
      const existing = prev.find((c) => correctionKey(c) === key);
      if (existing) {
        // Original value, id and who-recorded stay stable; only the value /
        // reason / time are refreshed.
        return [
          ...prev.filter((c) => correctionKey(c) !== key),
          { ...existing, value: spec.value, reason: spec.reason, by: spec.by || existing.by, at: new Date().toISOString() },
        ];
      }
      return [...prev, makeCorrection(spec)];
    });

  const removeCorrection = (c) => setCorrections((prev) => prev.filter((x) => correctionKey(x) !== correctionKey(c)));

  // Sign-in identity for the adjustment audit trail.
  useEffect(() => {
    base44.auth.me().then(setMe).catch(() => setMe(null));
  }, []);

  // Existing import drafts that can be opened (and corrected) without
  // re-uploading the workbook.
  useEffect(() => {
    let cancelled = false;
    base44.entities.ReportingPeriod.list('-year', 300).then((all) => {
      if (cancelled) return;
      setDrafts((all || []).filter((p) => p.bva_parsed_source && !p.published && p.bva_import_status !== 'final' && !isSuperseded(p) && !isDiscarded(p) && (!isRevision(p) || p.copy_status === 'verified')));
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Read-only: the latest validated BVA period before the target month sets
  // which sections this workbook is expected to contain (watch list,
  // transfers) and which reporting convention it used.
  useEffect(() => {
    if (!parsed || !confirm.month || !confirm.year) {
      setPrevious(null);
      setPreviousError(false);
      return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const target = Number(confirm.year) * 12 + Number(confirm.month);
        const periods = await base44.entities.ReportingPeriod.list('-year', 300);
        // One version per month: the current published one, else the latest final one.
        const prior = [...monthStates((periods || []).filter((p) => Number(p.year) * 12 + Number(p.month) < target)).values()]
          .map((st) => st.current || st.working)
          .filter((p) => p && p.bva_import_status === 'final')
          .sort((a, b) => b.year - a.year || b.month - a.month)[0];
        if (!prior) {
          if (!cancelled) { setPrevious(null); setCarried({ map: {}, from: null }); }
          return;
        }
        const [lines, transfers] = await Promise.all([
          base44.entities.BudgetLine.filter({ period_id: prior.id }, undefined, 1000),
          base44.entities.RecurringTransfer.filter({ period_id: prior.id }, undefined, 500),
        ]);
        if (!cancelled) {
          setCarried({ map: carriedGroupMap(lines || [], parsed?.detail?.categories || []), from: prior.label || null });
          setPrevious({
            label: prior.label,
            month: prior.month,
            year: prior.year,
            cutoffDate: prior.reporting_cutoff_date || null,
            detailCodes: (lines || []).filter((l) => l.bva_detail && l.qb_code).map((l) => String(l.qb_code)),
            transferCount: (transfers || []).length,
          });
        }
        if (!cancelled) setPreviousError(false);
      } catch {
        if (!cancelled) {
          setPrevious(null);
          setPreviousError(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [parsed, confirm.month, confirm.year, previousAttempt]);

  // The existing period this import targets: its confirmed group mappings feed
  // the validation display, and its persisted corrections are re-attached so
  // they survive refreshes.
  useEffect(() => {
    if (!parsed || !confirm.month || !confirm.year) {
      setMatched(null);
      setSavedGroupMap({});
      return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const periods = await base44.entities.ReportingPeriod.list('-year', 300);
        const info = importTarget(periods || [], confirm.month, confirm.year, targetId);
        const it = importIntent(periods || [], confirm.month, confirm.year);
        const match = info.target;
        if (cancelled) return;
        setTargetInfo(info);
        setIntent(it);
        setMatched(match);
        // The version whose classifications carry over: the draft / correction
        // being updated, else (a correction not started yet) the published one.
        const basis = match || it.target || it.current || null;
        const persisted = Array.isArray(basis?.bva_corrections) ? basis.bva_corrections : [];
        if (basis) {
          const lines = await base44.entities.BudgetLine.filter({ period_id: basis.id }, undefined, 1000);
          if (cancelled) return;
          setSavedGroupMap(groupMapFromLines(lines || []));
        } else {
          setSavedGroupMap({});
        }
        // A newly uploaded workbook carries only confirmed watch-list
        // classifications; earlier value corrections are listed, not applied.
        // A reopened draft (same workbook) keeps all of its corrections.
        const carriedOnly = fromFile ? persisted.filter((c) => c && c.kind === 'group') : persisted;
        setCorrections(carriedOnly);
        setPrevCorr(fromFile && persisted.length ? previousCorrections(persisted) : null);
        lastPersistedRef.current = JSON.stringify(carriedOnly);
      } catch {
        if (!cancelled) {
          setMatched(null);
          setSavedGroupMap({});
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [parsed, confirm.month, confirm.year, targetId, fromFile]);

  // The corrections layer: the original workbook stays untouched; adjusted
  // values are overlaid and every dependent total is recalculated from them.
  const adjusted = useMemo(() => applyCorrections(parsed, corrections), [parsed, corrections]);
  const overrideMap = useMemo(() => overridesFromCorrections(corrections), [corrections]);
  // Precedence: last month's confirmed groups, then this draft's own confirmed
  // groups, then corrections made here -- nothing an admin set is replaced.
  const mergedGroupMap = useMemo(() => ({ ...carried.map, ...savedGroupMap, ...groupMapFromCorrections(corrections) }), [carried, savedGroupMap, corrections]);

  const validation = useMemo(() => {
    if (!parsed) return null;
    return validateBva(adjusted, {
      cutoffDate: confirm.cutoffDate || adjusted.meta.cutoffDate,
      period: confirm.month && confirm.year ? { month: confirm.month, year: confirm.year } : null,
      previous,
      previousUnavailable: previousError,
      overrides: overrideMap,
      groupMap: mergedGroupMap,
    });
  }, [adjusted, confirm.cutoffDate, confirm.month, confirm.year, previous, previousError, overrideMap, mergedGroupMap]);

  // The server's review of the applied draft: every finding (this workbook's and
  // the checks against the previous month), grouped by root cause.
  const appliedId = applied && !applied.finalized ? applied.periodId : null;
  useEffect(() => {
    if (!appliedId) { setServerReview(null); return undefined; }
    let cancelled = false;
    periodTransition('check', appliedId).then((r) => !cancelled && setServerReview(r.ok && r.review ? r.review : null));
    return () => { cancelled = true; };
  }, [appliedId, applied, reviewAttempt]);
  // Before Apply (or if the server's review is unavailable): this workbook's own
  // findings, grouped the same way.
  const causes = useMemo(() => {
    if (serverReview?.causes) return serverReview.causes;
    if (!validation) return [];
    return groupByCause(validation.warnings.map((w) => {
      const e = explain(w.code);
      const kind = w.blocksFinalize ? 'blocker' : 'warning';
      return { code: w.code, title: e.title, problem: w.message || e.title, action: e.action, where: e.where, kind };
    }), { previousLabel: previous?.label || null });
  }, [serverReview, validation, previous]);

  // What the upload is compared with: the version clients see (a correction)
  // or the draft being updated; for a correction in progress, also that
  // correction (an identical re-upload changes nothing).
  useEffect(() => {
    const basis = intent?.mode === 'correct' || intent?.mode === 'continue' ? intent.current : intent?.mode === 'update' && intent.target?.bva_parsed_source ? intent.target : null;
    if (!parsed || !basis) { setCompareWith(null); return undefined; }
    let cancelled = false;
    const recordsOf = async (p) => {
      const [lines, cashAccounts, distributions, transfers] = await Promise.all([
        base44.entities.BudgetLine.filter({ period_id: p.id }, undefined, 2000),
        base44.entities.CashAccount.filter({ period_id: p.id }, undefined, 500),
        base44.entities.Distribution.filter({ period_id: p.id }, undefined, 500),
        base44.entities.RecurringTransfer.filter({ period_id: p.id }, undefined, 500),
      ]);
      return { period: p, lines: lines || [], cashAccounts: cashAccounts || [], distributions: distributions || [], transfers: transfers || [] };
    };
    (async () => {
      try {
        const records = await recordsOf(basis);
        const revisionRecords = intent.mode === 'continue' && intent.target ? await recordsOf(intent.target) : null;
        if (!cancelled) setCompareWith({ label: basis.label, published: !!basis.published, records, revisionRecords, source: basis.bva_parsed_source || null, revisionSource: intent.mode === 'continue' ? intent.target?.bva_parsed_source || null : null });
      } catch {
        if (!cancelled) setCompareWith(null);
      }
    })();
    return () => { cancelled = true; };
  }, [parsed, intent]);

  const summary = useMemo(() => {
    if (!compareWith || !validation || !adjusted || !confirm.month || !confirm.year) return null;
    try {
      const plan = planBvaImport({ parsed: adjusted, validation, confirm, groupMap: mergedGroupMap });
      const after = planRecords(plan);
      // The workbook a version was imported from, before any manual
      // corrections: re-uploading that same file is a duplicate even when the
      // version's figures differ from it because of those corrections.
      const sameAsSource = (src) => {
        if (!src) return false;
        try {
          const v = validateBva(src, { cutoffDate: confirm.cutoffDate });
          return changeSummary(planRecords(planBvaImport({ parsed: src, validation: v, confirm, groupMap: mergedGroupMap })), after).identical;
        } catch {
          return false;
        }
      };
      return {
        vsCurrent: changeSummary(compareWith.records, after),
        vsRevision: compareWith.revisionRecords ? changeSummary(compareWith.revisionRecords, after) : null,
        sameAsCurrentSource: sameAsSource(compareWith.source),
        sameAsRevisionSource: sameAsSource(compareWith.revisionSource),
      };
    } catch {
      return null;
    }
  }, [compareWith, validation, adjusted, confirm, mergedGroupMap]);
  // Nothing to do: the upload has the same figures as the published report
  // (no correction needed) or as the correction already in progress.
  const duplicate = !applied && fromFile && summary
    ? intent?.mode === 'correct' && summary.vsCurrent.identical
      ? `This workbook has the same figures as the published ${compareWith.label} report; there is nothing to correct.`
      : intent?.mode === 'correct' && summary.sameAsCurrentSource
        ? `This is the same workbook the published ${compareWith.label} report was imported from; there is nothing to correct.`
        : intent?.mode === 'continue' && (summary.vsRevision?.identical || summary.sameAsRevisionSource)
          ? `This workbook is already imported into the ${compareWith.label} correction in progress; nothing would change.`
          : null
    : null;

  const onFile = async (f) => {
    setFromFile(true);
    setNote('');
    setFile(f);
    setApplied(null);
    setLog([]);
    setBlockers([]);
    const buf = await f.arrayBuffer();
    const p = parseBvaWorkbook(buf);
    setParsed(p);
    const cd = p.meta.cutoffDate ? new Date(p.meta.cutoffDate) : null;
    setConfirm({
      month: p.meta.suggestedMonth || (cd ? cd.getUTCMonth() + 1 : ''),
      year: p.meta.suggestedYear || (cd ? cd.getUTCFullYear() : ''),
      cutoffDate: p.meta.cutoffDate || '',
    });
  };

  // Open a persisted import draft without the workbook file: its stored
  // (original) parse is restored and its corrections re-attached.
  const openDraft = (p) => {
    setFromFile(false);
    setFile(null);
    setApplied({ periodId: p.id, action: 'update', reopened: true });
    setTargetId(p.id);
    setLog([]);
    setBlockers([]);
    setParsed(p.bva_parsed_source);
    setConfirm({ month: p.month, year: p.year, cutoffDate: p.reporting_cutoff_date || '' });
  };

  const apply = async () => {
    if (!adjusted || !validation) return;
    setBusy(true);
    setLog([]);
    try {
      const meNow = me || (await base44.auth.me());
      // A published month: the server creates (or reuses) the draft correction
      // and verifies its copy first; the published report is never written.
      let chosenId = targetId;
      if (intent?.mode === 'correct' || intent?.mode === 'continue' || intent?.mode === 'blocked') {
        const prep = await periodTransition('prepare_import', null, { month: confirm.month, year: confirm.year, filename: file?.name || '', note });
        if (!prep.ok) {
          const why = (prep.blockers?.[0]?.message) || prep.error || 'Refused.';
          addLog(`✗ ${why}${/Nothing was imported/.test(why) ? '' : ' Nothing was imported.'}`);
          return;
        }
        chosenId = prep.target_id || chosenId;
        addLog(prep.mode === 'correct' ? '✓ Correction started from the published report (clients still see the published report).' : '✓ Using the correction already in progress.');
      }
      const existingPeriods = await base44.entities.ReportingPeriod.list('-year', 300);
      // Refuse before any write. The target is the chosen draft revision, or the
      // month's only editable version -- never a published, superseded or
      // discarded one (importTarget). An existing unpublished final version is
      // first reset to draft on the server, so no earlier "final" state can
      // cover re-imported figures. The server refuses the first write (the
      // period record) for a published or superseded period.
      const pre = importTarget(existingPeriods, confirm.month, confirm.year, chosenId);
      const match = pre.target;
      if (!pre.allowed) {
        addLog(`✗ ${pre.reason} Nothing was changed.`);
        return;
      }
      if (match) addLog(`Importing into ${isRevision(match) ? `the ${match.label} correction` : match.label}.`);
      if (pre.needsInvalidate) {
        const inv = await periodTransition('invalidate', match.id);
        if (!inv.ok) {
          addLog(`✗ Import refused by the server: ${(inv.blockers[0] && inv.blockers[0].message) || inv.error}. Nothing was changed.`);
          return;
        }
      }
      let existing = { budgetLines: [], cashAccounts: [], distributions: [], transfers: [] };
      if (match) {
        if (!isRevision(match)) addLog(`Existing ${MONTHS[Number(confirm.month) - 1]} ${confirm.year} period found (not published) — updating the draft in place.`);
        const [budgetLines, cashAccounts, distributions, transfers] = await Promise.all([
          base44.entities.BudgetLine.filter({ period_id: match.id }, undefined, 1000),
          base44.entities.CashAccount.filter({ period_id: match.id }, undefined, 500),
          base44.entities.Distribution.filter({ period_id: match.id }, undefined, 500),
          base44.entities.RecurringTransfer.filter({ period_id: match.id }, undefined, 500),
        ]);
        existing = { budgetLines: budgetLines || [], cashAccounts: cashAccounts || [], distributions: distributions || [], transfers: transfers || [] };
      }
      const groupMap = { ...carried.map, ...groupMapFromLines(existing.budgetLines), ...groupMapFromCorrections(corrections) };
      const plan = planBvaImport({
        parsed: adjusted,
        validation,
        confirm: {
          ...confirm,
          filename: file?.name || match?.source_filename || undefined,
          importedBy: meNow?.email || meNow?.full_name || '',
        },
        existingPeriods: match ? [match] : [],
        existing,
        groupMap,
      });
      // The stored parsed source stays the ORIGINAL workbook; corrections ride
      // along (and savings entries become period values).
      const periodWrite = periodWriteWithCorrections(plan, parsed, corrections);

      // 1. period
      let periodId = plan.periodId;
      if (plan.action === 'create') {
        // Created on the server as draft + unpublished in one write, verified
        // before success is reported; an existing month is never duplicated.
        addLog('Creating reporting period…');
        const created = await periodTransition('create', null, { data: periodWrite });
        if (!created.ok || !created.period_id) {
          const why = (created.blockers[0] && created.blockers[0].message) || created.error;
          addLog(`✗ The period was not created: ${why}. No budget lines, cash accounts, distributions or transfers were written.`);
          return;
        }
        periodId = created.period_id;
      } else {
        addLog('Updating reporting period…');
        await base44.entities.ReportingPeriod.update(periodId, periodWrite);
      }

      // 2. child entities
      for (const [name, entity] of [
        ['BudgetLine', 'BudgetLine'],
        ['CashAccount', 'CashAccount'],
        ['Distribution', 'Distribution'],
        ['RecurringTransfer', 'RecurringTransfer'],
      ]) {
        const key = { BudgetLine: 'budgetLines', CashAccount: 'cashAccounts', Distribution: 'distributions', RecurringTransfer: 'transfers' }[name];
        const bucket = plan[key];
        if (bucket.toCreate.length) {
          await base44.entities[entity].bulkCreate(bucket.toCreate.map((d) => ({ ...d, period_id: periodId })));
        }
        for (const u of bucket.toUpdate) await base44.entities[entity].update(u.id, u.data);
        for (const id of bucket.toDelete) await base44.entities[entity].delete(id);
        addLog(`${name}: +${bucket.toCreate.length} ~${bucket.toUpdate.length} -${bucket.toDelete.length}${bucket.replaced?.length ? ` (${bucket.replaced.length} replaced: a value became missing)` : ''}`);
      }
      lastPersistedRef.current = JSON.stringify(corrections);

      addLog(
        corrections.length
          ? `✓ Import applied as Draft with ${corrections.length} adjustment(s) — workbook preserved, not visible to clients.`
          : '✓ Import applied as Draft (not visible to clients). Review discrepancies below, then finalize.'
      );
      setApplied({ periodId, action: plan.action });
      refreshPeriods(periodId);
      setMatched(match ? { ...match, bva_corrections: corrections } : { id: periodId, published: false, month: Number(confirm.month), year: Number(confirm.year) });
      setSaveState('saved');
    } catch (e) {
      addLog(`✗ ${e.message || e}`);
    } finally {
      setBusy(false);
    }
  };

  // Finalize runs on the server: every rule is re-checked there and the period
  // becomes Final (validated, locked) in one write. It is NOT published --
  // publishing is a separate step in Review & Publish. Only structural
  // problems block; warnings never do.
  const finalize = async () => {
    if (!applied || !validation) return;
    setBusy(true);
    try {
      const res = await periodTransition('finalize', applied.periodId, { overrides: overrideMap });
      if (res.ok) {
        setBlockers([]);
        addLog('✓ Period marked Final (validated). Publish it from Review & Publish when ready.');
        setApplied({ ...applied, finalized: true });
        refreshPeriods(applied.periodId);
      } else {
        setBlockers(res.blockers);
        setReviewAttempt((n) => n + 1);
        addLog(`✗ Not finalized: ${res.blockers.length ? `${res.blockers.length} item(s) must be resolved (listed below)` : res.error}. Corrections stay saved on the draft.`);
      }
    } finally {
      setBusy(false);
    }
  };

  // Persist corrections to the draft as they are made (when a draft exists).
  // Before the first Apply they live in the session and ride through Apply.
  // (Defined after apply/finalize so the importer's published-month preflight
  // stays ahead of every entity write in this file — see publicationPaths.)
  // A newly uploaded workbook writes nothing until Import; after that (or for a
  // reopened draft) corrections are saved to the draft as they are made.
  const canPersist = !!matched && !matched.published && (!fromFile || !!applied);
  useEffect(() => {
    if (!canPersist) return undefined;
    const json = JSON.stringify(corrections);
    if (json === lastPersistedRef.current) return undefined;
    const t = setTimeout(async () => {
      setSaveState('saving');
      try {
        await base44.entities.ReportingPeriod.update(matched.id, { bva_corrections: corrections });
        lastPersistedRef.current = json;
        setSaveState('saved');
      } catch {
        setSaveState('error');
      }
    }, 600);
    return () => clearTimeout(t);
  }, [corrections, canPersist, matched]);

  const R = validation?.reconciled;
  const openWarnings = (validation?.warnings || []).filter((w) => w.blocksFinalize);
  const canFinalize = applied && !applied.finalized && openWarnings.length === 0;
  const SECTION_LABEL = { cash: 'Cash', distributions: 'Distributions', income: 'Income', expenseSummary: 'Expense groups', detail: 'Watch list (DETAIL)', transfers: 'Recurring transfers' };
  const sectionCount = { cash: R?.cash.accounts.length, distributions: R?.distributions.entities.length, income: R?.income.categories.length, expenseSummary: R?.expenses.groups.length, detail: R?.detail.categories.length, transfers: R?.transfers.items.length };
  const unmappedDetail = R ? R.detail.categories.filter((c) => (c.group || 'unassigned') === 'unassigned').length : null;
  // A workbook with none of the six BVA sections is not a monthly BVA workbook
  // at all -- most often the QuickBooks Transaction Report, which belongs on the
  // Transaction Detail tab. Say so plainly instead of showing empty panels.
  const notBva = !!parsed && ['cash', 'distributions', 'income', 'expenseSummary', 'detail', 'transfers']
    .every((k) => (parsed.sections?.[k]?.status || 'absent') === 'absent');
  const openDetailTab = () => {
    const next = new URLSearchParams(params);
    next.set('import', 'detail');
    setParams(next);
  };

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-stone-200 bg-white p-6">
        <div className="flex items-center gap-3">
          <span className="rounded-full bg-stone-100 p-2 text-stone-600"><FileSpreadsheet className="h-5 w-5" /></span>
          <div>
            <p className="font-display text-lg">Monthly BVA Workbook</p>
            <p className="text-sm text-stone-500">
              The BVA Excel report is the source of truth for the dashboard. Upload it, confirm the reporting month and
              cutoff date, resolve every validation issue inline, then finalize.
            </p>
          </div>
        </div>

        <input
          type="file"
          accept=".xlsx"
          className="mt-4 text-xs text-stone-500 file:mr-3 file:rounded-full file:border-0 file:bg-stone-900 file:px-4 file:py-2 file:text-white file:cursor-pointer"
          onChange={(e) => e.target.files[0] && onFile(e.target.files[0])}
        />
        {file && <p className="mt-2 text-xs text-stone-500">Selected: {file.name}</p>}

        {notBva && (
          <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm" data-testid="not-bva-workbook">
            <p className="font-medium text-stone-800">This file is not a monthly BVA workbook.</p>
            <p className="mt-1 text-stone-700">
              None of the BVA sections were found in it (Cash, Income, Expense groups, Watch list).
              It reads as {parsed.meta.titleText ? `“${parsed.meta.titleText}”` : 'a QuickBooks transaction report'}, which is the drill-down
              detail, not the monthly budget report. Attach it on the <span className="font-medium">Transaction Detail</span> tab instead;
              this screen needs the BVA Excel report.
            </p>
            <button type="button" className="mt-3 rounded-full border border-stone-300 bg-white px-4 py-1.5 text-sm font-medium text-stone-700 hover:bg-stone-100" onClick={openDetailTab}>
              Open Transaction Detail
            </button>
          </div>
        )}

        {drafts.length > 0 && (
          <details className="mt-4 text-xs text-stone-500" data-testid="advanced-open-draft">
            <summary className="cursor-pointer">Advanced: reopen an import draft without the workbook</summary>
            <div className="mt-2">
            <CaptionLabel className="text-xs text-stone-500">Corrections are restored from the draft</CaptionLabel>
            <select
              className="mt-1 w-full rounded-md border border-stone-200 bg-white px-3 py-2 text-sm"
              value=""
              onChange={(e) => {
                const p = drafts.find((d) => d.id === e.target.value);
                if (p) openDraft(p);
              }}
            >
              <option value="">Open a draft period…</option>
              {drafts.map((d) => (
                <option key={d.id} value={d.id}>
                  {versionLabel(d)} — draft{d.source_filename ? ` · ${d.source_filename}` : ''}
                </option>
              ))}
            </select>
            </div>
          </details>
        )}

        {parsed && !notBva && (
          <>
            <div className="mt-5 grid gap-4 sm:grid-cols-3">
              <div>
                <Label className="text-xs text-stone-500">Reporting month</Label>
                <select
                  className="mt-1 w-full rounded-md border border-stone-200 bg-white px-3 py-2 text-sm"
                  value={confirm.month}
                  onChange={(e) => setConfirm({ ...confirm, month: Number(e.target.value) })}
                >
                  <option value="">—</option>
                  {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
                </select>
              </div>
              <div>
                <Label className="text-xs text-stone-500">Reporting year</Label>
                <Input type="number" className="mt-1" value={confirm.year} onChange={(e) => setConfirm({ ...confirm, year: Number(e.target.value) })} />
              </div>
              <div>
                <Label className="text-xs text-stone-500">Reporting cutoff date</Label>
                <Input type="date" className="mt-1" value={confirm.cutoffDate} onChange={(e) => setConfirm({ ...confirm, cutoffDate: e.target.value })} />
              </div>
            </div>
            <p className="mt-2 text-xs text-stone-400">
              Workbook title: <span className="font-medium">{parsed.meta.titleText || '—'}</span> · sheets:{' '}
              <span className="font-medium">{(parsed.meta.sheetNames || [parsed.meta.sheetName]).join(', ')}</span> · detected cutoff:{' '}
              <span className="font-medium">{parsed.meta.cutoffDate || 'none'}</span>. Confirm above — the period is not
              inferred from the filename.
            </p>
            {intent && confirm.month && confirm.year && (
              <div className={`mt-2 rounded-lg border p-3 text-sm ${intent.mode === 'blocked' ? 'border-rose-200 bg-rose-50 text-rose-800' : intent.mode === 'correct' || intent.mode === 'continue' ? 'border-amber-200 bg-amber-50 text-stone-700' : 'border-stone-200 bg-stone-50 text-stone-600'}`} data-testid="import-target" data-mode={intent.mode}>
                {intent.mode === 'create' && <p>Creates the {MONTHS[Number(confirm.month) - 1]} {confirm.year} report as a draft.</p>}
                {intent.mode === 'update' && <p>Updates the {intent.target ? versionLabel(intent.target) : `${MONTHS[Number(confirm.month) - 1]} ${confirm.year}`} draft{intent.target?.status === 'final' ? ' (it returns to draft, so it can be finalized again)' : ''}. Clients do not see it until it is published.</p>}
                {intent.mode === 'correct' && <p><span className="font-medium">{intent.current.label} is published.</span>{duplicate ? '' : ` This upload becomes a corrected ${intent.current.label} report. Clients keep seeing the current report until you publish the correction; the current version is kept in history.`}</p>}
                {intent.mode === 'continue' && <p>Updates the correction of {intent.current?.label || versionLabel(intent.target)} you started{intent.target?.revision_created_at ? ` on ${String(intent.target.revision_created_at).slice(0, 10)}` : ''} (not yet published{intent.target?.status === 'final' ? '; it returns to draft, so it can be finalized again' : ''}). Clients keep seeing the current report until you publish it.</p>}
                {intent.mode === 'blocked' && <p>{intent.reason}</p>}
                {intent.mode === 'correct' && !applied && !duplicate && (
                  <input className="mt-2 h-8 w-full rounded-md border border-stone-200 bg-white px-3 text-xs" placeholder="Optional note about this correction (recorded with it)" value={note} onChange={(e) => setNote(e.target.value)} />
                )}
                {targetInfo?.allowed && targetInfo.candidates?.length > 1 && (
                  <details className="mt-2 text-xs text-stone-500">
                    <summary className="cursor-pointer">Advanced: choose which draft to update</summary>
                    <select className="mt-2 w-full rounded-md border border-stone-200 bg-white px-3 py-2 text-sm" value={targetInfo.target?.id || ''} onChange={(e) => setTargetId(e.target.value)}>
                      {targetInfo.candidates.map((c) => <option key={c.id} value={c.id}>{versionLabel(c)}</option>)}
                    </select>
                  </details>
                )}
              </div>
            )}
            {duplicate && <p className="mt-2 rounded-lg border border-stone-300 bg-white p-3 text-sm text-stone-700" data-testid="duplicate-upload">{duplicate}</p>}
            {summary && !duplicate && (
              <ImportChangeSummary summary={summary.vsCurrent} comparedWith={compareWith.label} published={compareWith.published} />
            )}
            {prevCorr && !duplicate && (prevCorr.notApplied.length > 0 || prevCorr.savingsKept.length > 0) && (
              <div className="mt-3 rounded-xl border border-stone-200 bg-white p-4 text-sm" data-testid="previous-corrections">
                {prevCorr.notApplied.length > 0 && (
                  <>
                    <p className="font-medium text-stone-800">Previous corrections not applied ({prevCorr.notApplied.length})</p>
                    <p className="mt-0.5 text-xs text-stone-500">These were made to the earlier workbook. The updated workbook is used as it is; re-apply any that are still needed below.</p>
                    <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-stone-600">
                      {prevCorr.notApplied.map((c, i) => (
                        <li key={`${c.kind}-${c.target}-${i}`}>{c.target || c.path}{c.value != null && c.kind !== 'override' ? ` → ${typeof c.value === 'number' ? fmtCurrency(c.value) : c.value}` : ''}{c.reason ? ` · ${c.reason}` : ''}</li>
                      ))}
                    </ul>
                  </>
                )}
                {prevCorr.savingsKept.length > 0 && <p className="mt-2 text-xs text-stone-500">Savings figures entered by hand (not in the workbook) stay as they are.</p>}
                {prevCorr.groupsCarried.length > 0 && <p className="mt-1 text-xs text-stone-500">{prevCorr.groupsCarried.length} confirmed watch-list classification(s) carried over.</p>}
              </div>
            )}
            {parsed.sections && (
              <div className="mt-3 rounded-xl border border-stone-100 bg-stone-50 p-3 text-xs text-stone-600" data-testid="section-inventory">
                <p className="mb-1 uppercase tracking-[0.12em] text-stone-400">Sections found</p>
                {Object.keys(SECTION_LABEL).map((k) => {
                  const sec = parsed.sections[k] || { status: 'absent' };
                  const where = sec.sheet != null ? `sheet ${sec.sheet + 1}, row ${sec.row}${sec.layout && sec.layout !== 'labelled' ? `, ${sec.layout}` : ''}` : '';
                  return (
                    <div key={k} className="flex justify-between gap-3">
                      <span>{SECTION_LABEL[k]}</span>
                      <span className={sec.status === 'parsed' ? 'text-stone-600' : 'text-rose-700'}>
                        {sec.status === 'parsed' ? `${sectionCount[k] ?? 0} row(s) · ${where}` : `${sec.status}${where ? ` · ${where}` : ''}`}
                      </span>
                    </div>
                  );
                })}
                {(parsed.sections.informational || []).length > 0 && (
                  <p className="mt-1 text-stone-400">
                    Recognized but not imported:{' '}
                    {parsed.sections.informational.map((i) => `${i.type.replace(/_/g, ' ')} (sheet ${i.sheet + 1}, row ${i.row})`).join('; ')}
                  </p>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {parsed && !notBva && validation && (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-2xl border border-stone-200 bg-white p-6">
            <p className="text-xs uppercase tracking-[0.14em] text-stone-500">Extracted &amp; independently validated</p>
            <div className="mt-3 divide-y divide-stone-100">
              <Line label="Elapsed months / Budget" value={`${validation.elapsedMonths ?? "missing"} / ${validation.elapsedMonths == null ? "—" : fmtPct(validation.pacePct * 100)}`} />
              <Line label="Total Cash" value={money(R.cash.total)} />
              <Line label="YTD Income" value={money(R.income.actualTotal)} />
              <Line label="Annual Budgeted Income" value={money(R.income.budgetTotal)} sub={R.income.workbookBudgetTotal != null && R.income.workbookBudgetTotal !== R.income.budgetTotal ? `workbook ${money(R.income.workbookBudgetTotal)}` : ''} />
              <Line label="YTD Expenses" value={money(R.expenses.actualTotal)} />
              <Line label="Annual Budgeted Expenses" value={money(R.expenses.budgetTotal)} />
              <Line label="Overall variance to Budget" value={`${money(R.expenses.overall.varianceToPace)} (${R.expenses.overall.variancePct == null ? "—" : fmtPct(R.expenses.overall.variancePct * 100)})`} />
              <Line
                label="Distributions YTD (calculated from quarterly distributions)"
                value={money(R.distributions.entitySum)}
                sub={R.distributions.workbookReportedTotal != null && !R.distributions.reconciled ? `workbook displayed ${money(R.distributions.workbookReportedTotal)}` : ''}
              />
              <Line label="Recurring transfers total" value={money(R.transfers.total)} />
              <Line
                label="Monitored detail categories"
                value={R.detail.categories.length}
                sub={unmappedDetail ? `${unmappedDetail} need group mapping` : 'all group-mapped'}
              />
            </div>
          </div>

          {causes.length > 0 && (
            <div className="rounded-2xl border border-stone-200 bg-white p-6" data-testid="import-causes">
              <p className="text-xs uppercase tracking-[0.14em] text-stone-500">Before importing</p>
              <p className="mt-1 text-xs text-stone-500">
                {serverReview?.causes ? 'Includes the checks against the previous month, for the draft as last applied.' : 'This workbook\'s own checks; the checks against the previous month run once the draft is applied.'}
                {' '}The dashboard shows what the workbook contains; blanks are shown as missing (never $0.00). Warnings never block and need no written reason. Only a problem that stops the workbook being shown faithfully must be fixed.
              </p>
              {causes.some((c) => c.bucket === 'blockers') && (
                <div className="mt-4 text-sm" data-testid="import-causes-blockers">
                  <p className="text-xs font-medium uppercase tracking-[0.12em] text-rose-700">Must be fixed — the workbook cannot be shown faithfully</p>
                  <CauseList causes={causes} bucket="blockers" />
                </div>
              )}
              {/* Warnings are read in one place, the Validation Warnings tab. */}
              {causes.some((c) => c.bucket === 'warnings') && (
                <p className="mt-4 text-sm text-stone-600" data-testid="import-causes-warnings">
                  {causes.filter((c) => c.bucket === 'warnings').length} warning cause{causes.filter((c) => c.bucket === 'warnings').length === 1 ? '' : 's'} — never blocking.
                  {' '}Once the draft is imported they are listed, with what to do, in the <span className="font-medium">Validation Warnings</span> tab.
                </p>
              )}
            </div>
          )}

          <div className="rounded-2xl border border-stone-200 bg-white p-6">
            <p className="text-xs uppercase tracking-[0.14em] text-stone-500">Validation discrepancies — each finding in detail</p>
            {validation.warnings.length === 0 ? (
              <p className="mt-3 flex items-center gap-2 text-sm text-emerald-700"><CheckCircle2 className="h-4 w-4" /> No discrepancies — every reconciliation passed.</p>
            ) : (
              <details className="mt-3" open={validation.warnings.length <= 5} data-testid="finding-details">
              <summary className="cursor-pointer text-sm text-stone-600">Each finding on its own ({validation.warnings.length}) — details and optional source-value corrections</summary>
              <div className="mt-3 space-y-3">
                {validation.warnings.map((w) => {
                  const srcPath = WARNING_SOURCE_PATHS[w.code] || null;
                  const srcCorrection = srcPath ? corrections.find((c) => c.kind === 'source' && c.path === srcPath) : null;
                  return (
                    <div key={w.code} className={`rounded-xl border p-3 text-sm ${w.blocksFinalize ? 'border-rose-200 bg-rose-50' : 'border-amber-200 bg-amber-50'}`}>
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                        <div className="min-w-0">
                          <p className="font-medium">{w.code}</p>
                          <p className="text-stone-600">{w.message}</p>
                          {w.sourceValue != null && (
                            <p className="mt-1 text-xs tabular-nums text-stone-500">
                              workbook {warnValue(w, w.sourceValue)} · calculated {warnValue(w, w.calculatedValue)}
                              {w.difference != null && w.code !== 'pace_proxy_divergence' ? ` · Δ ${fmtCurrency(w.difference)}` : ''}
                            </p>
                          )}
                          {w.blocksFinalize && (
                            <p className="mt-2 text-xs font-medium text-rose-700">Must be fixed before finalizing: the workbook cannot be shown faithfully until it is.</p>
                          )}
                          {srcPath && (
                            <SourceValueControl
                              warning={{ ...w, sourcePath: srcPath }}
                              correction={srcCorrection}
                              onSave={setSaveCorrection}
                              onRemove={removeCorrection}
                              by={by}
                            />
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              </details>
            )}
          </div>
        </div>
      )}

      {parsed && !notBva && validation && (
        <BvaCorrectionsPanel
          validation={validation}
          parsed={parsed}
          corrections={corrections}
          onSave={setSaveCorrection}
          onRemove={removeCorrection}
          savedGroupMap={savedGroupMap}
          carried={carried}
          cutoffDate={confirm.cutoffDate}
          saveState={saveState}
          by={by}
        />
      )}

      {parsed && !notBva && (
        <div className="flex flex-wrap items-center gap-3">
          <Button className="rounded-full" disabled={busy || !confirm.month || !confirm.year || !confirm.cutoffDate || !!duplicate || intent?.mode === 'blocked'} onClick={apply}>
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            {applied ? 'Re-apply import (writes corrections to the draft)' : intent?.mode === 'correct' || intent?.mode === 'continue' ? 'Import correction' : 'Import (draft)'}
          </Button>
          {applied && !applied.finalized && (
            <Button variant="outline" className="rounded-full" disabled={busy || !canFinalize} onClick={finalize}>
              Mark Final (validated)
            </Button>
          )}
          {applied && !applied.finalized && openWarnings.length > 0 && (
            <span className="text-xs text-rose-700">
              {`${openWarnings.length} problem(s) must be fixed before finalizing.`}
            </span>
          )}
          {applied?.finalized && <span className="inline-flex items-center gap-1 text-xs text-emerald-700"><CheckCircle2 className="h-4 w-4" /> Final</span>}
        </div>
      )}

      {previousError && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm" data-testid="previous-unavailable">
          <p className="text-stone-700">The previous period could not be loaded, so the checks against it did not run. Finalizing is blocked until they do.</p>
          <button type="button" className="mt-3 rounded-full border border-stone-300 bg-white px-4 py-1.5 text-sm font-medium text-stone-700 hover:bg-stone-100" onClick={() => setPreviousAttempt((n) => n + 1)}>
            Retry
          </button>
        </div>
      )}

      {blockers.length > 0 && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5">
          <p className="mb-2 text-xs uppercase tracking-[0.12em] text-rose-700">Finalization blocked: the workbook cannot be shown faithfully</p>
          <div className="space-y-3 text-sm">
            {blockers.map((b) => (
              <p key={b.code} className="text-stone-700">{b.message}</p>
            ))}
          </div>
        </div>
      )}

      {log.length > 0 && (
        <div className="rounded-2xl border border-stone-200 bg-stone-50 p-5">
          <p className="mb-2 text-xs uppercase tracking-[0.12em] text-stone-400">Import log</p>
          <div className="space-y-1 font-mono text-xs text-stone-600">{log.map((l, i) => <div key={i}>{l}</div>)}</div>
        </div>
      )}
    </div>
  );
}