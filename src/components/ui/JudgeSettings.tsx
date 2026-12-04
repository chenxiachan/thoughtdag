import { useEffect, useRef, useState } from 'react';
import { Info, Loader2, Scale } from 'lucide-react';
import { useUiStore } from '../../lib/ui-store';
import { useModels } from '../../lib/use-models';
import {
  DASHSCOPE_MODELS,
  DASHSCOPE_REGIONS,
  extractBailianRegion,
  normalizeDashScopeRegion,
  resolveDashScopeEndpoint,
  judgeSelfTest,
  storedOpenRouterKey,
  storedDashScopeKey,
  judgeConfigured,
  judgeTripped,
  effectiveProvider,
  hasEnvDashScope,
  setEnvDashScope,
  type DashScopeRegion,
  type JudgeProviderId,
  type JudgeResult,
} from '../../lib/judge';
import { useT, fmt } from '../../i18n';

// The decision model (the judge), configured where the other keys are.
// One switch with what it buys; when on, the app looks for a way to reach
// one — the OpenRouter access already saved counts — and checks that it
// answers; otherwise the provider inputs unfold: TypeSafe, Cloudflare, DashScope,
// any self-hosted /v1/systemone, or the chat model as an uncalibrated stand-in.
// Off, every decision falls back to its rule.

const PROVIDERS: JudgeProviderId[] = ['openrouter', 'typesafe', 'cloudflare', 'dashscope', 'custom', 'llm', 'off'];

export default function JudgeSettings() {
  const t = useT();
  const judgeCfg = useUiStore((s) => s.judge);
  const setJudge = useUiStore((s) => s.setJudge);
  const modelsData = useModels();
  const dashscopeEnv = !!(modelsData?.capabilities as { dashscopeEnv?: boolean } | undefined)?.dashscopeEnv;
  const [, setEnvSynced] = useState(hasEnvDashScope);
  useEffect(() => {
    setEnvDashScope(dashscopeEnv);
    setEnvSynced(dashscopeEnv);
  }, [dashscopeEnv]);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: true; r: JudgeResult } | { ok: false; error: string } | null>(null);
  const [choosing, setChoosing] = useState(false);
  const testSeqRef = useRef(0);
  const storedKey = storedOpenRouterKey();
  const storedDash = storedDashScopeKey();
  const dashscopeRegionValue = extractBailianRegion(judgeCfg.dashscopeWorkspace)
    ?? (judgeCfg.dashscopeRegionExplicit
      ? normalizeDashScopeRegion(judgeCfg.dashscopeRegion)
      : (storedDash?.region ?? normalizeDashScopeRegion(judgeCfg.dashscopeRegion)));
  const resolvedDashScopeUrl = resolveDashScopeEndpoint(judgeCfg.dashscopeWorkspace || storedDash?.workspace, dashscopeRegionValue);
  const on = judgeCfg.provider !== 'off';
  const configured = judgeConfigured(judgeCfg);
  const effective = effectiveProvider(judgeCfg);
  const tripped = judgeTripped();

  const invalidateTest = () => {
    testSeqRef.current += 1;
    setTest(null);
    setTesting(false);
  };
  const runTest = async (cfg = judgeCfg) => {
    const seq = ++testSeqRef.current;
    setTesting(true); setTest(null);
    try {
      const r = await judgeSelfTest(cfg);
      if (testSeqRef.current === seq) setTest({ ok: true, r });
    } catch (e) {
      if (testSeqRef.current === seq) setTest({ ok: false, error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (testSeqRef.current === seq) setTesting(false);
    }
  };
  // a provider that is reachable in principle is checked once, so the row says whether it answers
  useEffect(() => {
    if (!on || !configured || test || testing) return;
    void runTest(judgeCfg);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, configured, effective]);

  const field = (label: string, value: string, onChange: (v: string) => void, extra: { placeholder?: string; secret?: boolean; hint?: string; list?: string; dataAttr?: string } = {}) => (
    <label className="block">
      <span className="block text-2xs text-ink-faint mb-0.5">{label}</span>
      <input
        type={extra.secret ? 'password' : 'text'}
        value={value}
        onChange={(e) => { setChoosing(true); onChange(e.target.value); invalidateTest(); }}
        placeholder={extra.placeholder}
        list={extra.list}
        spellCheck={false}
        autoComplete="off"
        className="w-full text-xs font-mono bg-wash border border-line rounded-md px-2 py-1 focus:outline-none focus:border-accent/60"
        {...(extra.dataAttr ? { [extra.dataAttr]: '' } : {})}
      />
      {extra.hint && <span className="block text-2xs text-ink-faint mt-0.5">{extra.hint}</span>}
    </label>
  );
  const providerLabel = (p: JudgeProviderId) => t(`judge.provider.${p}` as 'judge.provider.none');
  const usingStored = effective === 'openrouter' && !judgeCfg.openrouterKey && !!storedKey;

  return (
    <div className="border border-line rounded-xl px-3 py-2.5 bg-surface" data-judge-settings data-judge-on={on ? 'on' : 'off'}>
      <div className="flex items-center gap-2">
        <Scale size={14} strokeWidth={1.75} className="text-accent" />
        <span className="text-sm font-medium text-ink flex-1">{t('judge.title')}</span>
        <span className="text-ink-faint cursor-help" title={t('judge.does')} data-judge-info><Info size={13} strokeWidth={1.75} /></span>
      </div>
      <p className="text-2xs text-ink-faint mt-1 leading-relaxed">{t('judge.oneLine')}</p>

      {(
        <div className="mt-2 space-y-2" data-judge-body>
          {/* what is in use, and whether it answers */}
          <div className="flex items-center gap-2 flex-wrap text-2xs">
            <span className="text-ink-muted" data-judge-effective={effective}>{usingStored ? t('judge.detected') : configured ? providerLabel(effective) : on ? t('judge.stateNoApi') : t('judge.stateOff')}</span>
            {!choosing && <button onClick={() => setChoosing(true)} className="text-accent hover:underline" data-judge-other>{t('judge.otherProvider')}</button>}
          </div>
          {(choosing || !configured) && (
            <label className="block">
              <span className="block text-2xs text-ink-faint mb-0.5">{t('judge.providerLabel')}</span>
              <select value={judgeCfg.provider === 'none' ? 'openrouter' : judgeCfg.provider} onChange={(e) => { setChoosing(true); setJudge({ provider: e.target.value as JudgeProviderId }); invalidateTest(); }} className="w-full bg-wash border border-line rounded-md px-2 py-1 text-xs" data-judge-provider>
                {PROVIDERS.map((p) => <option key={p} value={p}>{providerLabel(p)}</option>)}
              </select>
            </label>
          )}
          {(choosing || !configured) && (
            <div className="space-y-2">
              {(judgeCfg.provider === 'openrouter' || judgeCfg.provider === 'none') && field(t('judge.key'), judgeCfg.openrouterKey || storedKey, (v) => setJudge({ openrouterKey: v, provider: 'openrouter' }), { secret: true, placeholder: 'sk-or-…', hint: usingStored ? t('judge.openrouterStored') : t('judge.openrouterHint') })}
              {judgeCfg.provider === 'typesafe' && field(t('judge.key'), judgeCfg.typesafeKey, (v) => setJudge({ typesafeKey: v }), { secret: true, hint: t('judge.typesafeHint') })}
              {judgeCfg.provider === 'cloudflare' && (<>
                {field(t('judge.account'), judgeCfg.cloudflareAccount, (v) => setJudge({ cloudflareAccount: v }))}
                {field(t('judge.token'), judgeCfg.cloudflareToken, (v) => setJudge({ cloudflareToken: v }), { secret: true, hint: t('judge.cloudflareHint') })}
              </>)}
              {judgeCfg.provider === 'dashscope' && (<>
                {field(t('judge.dashscopeWorkspace'), judgeCfg.dashscopeWorkspace ?? '', (v) => {
                  const detected = extractBailianRegion(v);
                  setJudge({
                    dashscopeWorkspace: v,
                    ...(detected ? { dashscopeRegion: detected, dashscopeRegionExplicit: true } : {}),
                  });
                }, {
                  placeholder: 'llm-xxxxxxxx / https://llm-xxx.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
                  hint: resolvedDashScopeUrl ? `→ ${resolvedDashScopeUrl}` : t('judge.dashscopeWorkspaceHint'),
                  dataAttr: 'data-judge-dashscope-workspace',
                })}
                <label className="block">
                  <span className="block text-2xs text-ink-faint mb-0.5">{t('judge.dashscopeRegion')}</span>
                  <select
                    value={dashscopeRegionValue}
                    onChange={(e) => {
                      const nextReg = e.target.value as DashScopeRegion;
                      const ws = judgeCfg.dashscopeWorkspace ?? '';
                      const updatedWs = /\.[a-z0-9-]+\.maas\.aliyuncs\.com\b/i.test(ws)
                        ? ws.replace(/\.[a-z0-9-]+\.maas\.aliyuncs\.com\b/i, `.${nextReg}.maas.aliyuncs.com`)
                        : ws;
                      setChoosing(true);
                      setJudge({
                        dashscopeRegion: nextReg,
                        dashscopeRegionExplicit: true,
                        ...(updatedWs !== ws ? { dashscopeWorkspace: updatedWs } : {}),
                      });
                      invalidateTest();
                    }}
                    className="w-full bg-wash border border-line rounded-md px-2 py-1 text-xs"
                    data-judge-dashscope-region
                  >
                    {DASHSCOPE_REGIONS.map((reg) => (
                      <option key={reg} value={reg}>{t(`judge.dashscopeRegion.${reg}` as 'judge.dashscopeRegion.cn-beijing')}</option>
                    ))}
                  </select>
                </label>
                {field(t('judge.key'), judgeCfg.dashscopeKey, (v) => setJudge({
                  dashscopeKey: v,
                  ...(!judgeCfg.dashscopeKey.trim() && v.trim() && !judgeCfg.dashscopeRegionExplicit && storedDash?.region
                    ? { dashscopeRegion: storedDash.region }
                    : {}),
                }), {
                  secret: true,
                  placeholder: 'sk-…',
                  hint: dashscopeEnv && !judgeCfg.dashscopeKey.trim() ? t('judge.dashscopeEnvHint') : t('judge.dashscopeKeyHint'),
                  dataAttr: 'data-judge-dashscope-key',
                })}
                {field(t('judge.model'), judgeCfg.dashscopeModel === 'qwen-plus' ? '' : (judgeCfg.dashscopeModel ?? ''), (v) => setJudge({ dashscopeModel: v }), {
                  placeholder: 'decision-model',
                  hint: t('judge.dashscopeModelHint'),
                  list: 'dashscope-judge-models',
                  dataAttr: 'data-judge-dashscope-model',
                })}
                <datalist id="dashscope-judge-models">
                  {DASHSCOPE_MODELS.map((m) => <option key={m} value={m} />)}
                </datalist>
              </>)}
              {judgeCfg.provider === 'custom' && (<>
                {field(t('judge.url'), judgeCfg.customUrl, (v) => setJudge({ customUrl: v }), { placeholder: 'http://127.0.0.1:8000/v1/systemone', hint: t('judge.urlHint') })}
                {field(t('judge.model'), judgeCfg.customModel, (v) => setJudge({ customModel: v }), { placeholder: 'jev-latest', hint: t('judge.modelHint') })}
                {field(t('judge.keyOptional'), judgeCfg.customKey, (v) => setJudge({ customKey: v }), { secret: true })}
              </>)}
              {judgeCfg.provider === 'llm' && <p className="text-2xs text-ink-faint leading-relaxed">{t('judge.llmHint')}</p>}
            </div>
          )}
          <div className="flex items-center gap-3 flex-wrap">
            <button onClick={() => void runTest()} disabled={!configured} className="text-xs px-3 py-1 rounded-lg bg-accent/10 text-accent hover:bg-accent/20 disabled:opacity-50 flex items-center gap-1.5" data-judge-test>
              {testing && <Loader2 size={12} className="animate-spin" />} {t('judge.test')}
            </button>
            {testing && !test && <span className="text-2xs text-ink-faint">{t('judge.checking')}</span>}
            {test && (test.ok
              ? <span className="text-2xs text-ink-muted font-mono" data-judge-test-result>{fmt(t('judge.available'), { model: test.r.model || providerLabel(test.r.provider), ms: test.r.ms, c: t(test.r.calibrated ? 'judge.calibrated' : 'judge.uncalibrated') })}</span>
              : <span className="text-2xs text-red-500" data-judge-test-result>{fmt(t('judge.unavailable'), { e: test.error })}</span>)}
            {tripped && <span className="text-2xs text-amber-600" data-judge-tripped>{fmt(t('judge.trippedNow'), { s: Math.max(1, Math.round((tripped.until - Date.now()) / 1000)) })}</span>}
          </div>
        </div>
      )}

    </div>
  );
}
