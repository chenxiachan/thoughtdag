import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentReachChannelInfo,
  AgentReachChannelsPayload,
  AgentReachErrorCode,
  AgentReachRequest,
  AgentReachResponse,
  SearchResultItem,
} from './types';

export type ExecFileRunner = (
  exe: string,
  args: string[],
  opts: { timeout: number; signal?: AbortSignal; windowsHide?: boolean; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

const ALLOWED_CHANNELS = new Set([
  'web',
  'github',
  'v2ex',
  'youtube',
  'bilibili',
  'xiaohongshu',
  'twitter',
  'reddit',
  'linkedin',
  'boss',
  'facebook',
  'instagram',
  'xueqiu',
  'xiaoyuzhou',
]);

const ALLOWED_READ_ACTIONS = new Set([
  'search',
  'read',
  'subtitle',
  'hot',
  'node',
  'quote',
  'comments',
  'thread',
  'profile',
  'tweets',
  'posts',
  'jobs',
  'subreddit',
  'hot_posts',
  'hot_stocks',
  'user',
]);

const BLOCKED_ACTIONS = new Set([
  'login',
  'logout',
  'add',
  'remove',
  'setup',
  'configure',
  'uninstall',
  'update',
  'browser',
  'skill',
  'check',
]);

function hasUnsafeControlOrFlag(s: string, allowLeadingDash = false): boolean {
  if (!s || s.includes('\0')) return true;
  if (!allowLeadingDash && s.startsWith('-')) return true;
  return false;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function defaultExecFileRunner(
  exe: string,
  args: string[],
  opts: { timeout: number; signal?: AbortSignal; windowsHide?: boolean; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      args,
      {
        timeout: opts.timeout,
        signal: opts.signal,
        windowsHide: opts.windowsHide ?? true,
        maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          const enriched = err as Error & { stdout?: string; stderr?: string };
          enriched.stdout = stdout;
          enriched.stderr = stderr;
          reject(enriched);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

function defaultResolveExecutable(customPath?: string): string | null {
  const binName = process.platform === 'win32' ? 'agent-reach.exe' : 'agent-reach';
  if (customPath && customPath.trim()) {
    const cleaned = customPath.trim();
    if (!cleaned.includes('\0') && existsSync(cleaned)) {
      return cleaned;
    }
  }

  const envPath = process.env.PATH ?? '';
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    if (existsSync(candidate)) return candidate;
  }

  const localBin = path.join(os.homedir(), '.local', 'bin', binName);
  if (existsSync(localBin)) return localBin;

  return null;
}

function mapErrorCode(rawCode: string, message: string): AgentReachErrorCode {
  const c = rawCode.toUpperCase();
  const m = message.toLowerCase();
  if (c === 'NEED_LOGIN' || c === 'LOGIN_REQUIRED' || m.includes('login required')) return 'NEED_LOGIN';
  if (c === 'PLATFORM_BLOCKED' || m.includes('blocked') || m.includes('captcha')) return 'PLATFORM_BLOCKED';
  if (c === 'RATE_LIMITED' || m.includes('rate limit') || m.includes('429')) return 'RATE_LIMITED';
  if (c === 'BUSY' || m.includes('busy')) return 'BUSY';
  if (c === 'NOT_ADDED' || c === 'CHANNEL_NOT_ADDED' || m.includes('not added') || m.includes('not_added')) {
    return 'NOT_ADDED';
  }
  return 'EXEC_FAILED';
}

function guidanceForError(code: AgentReachErrorCode, channel: string, hint?: string): string {
  switch (code) {
    case 'NOT_INSTALLED':
      return 'Install agent-reach and ensure it is on PATH or ~/.local/bin.';
    case 'NEED_LOGIN':
      return hint || `Run "agent-reach login ${channel}" in your terminal to sign in locally, then retry.`;
    case 'NOT_ADDED':
      return hint || `Run "agent-reach add ${channel}" in your terminal first to enable this channel.`;
    case 'PLATFORM_BLOCKED':
      return 'The target platform blocked automated access. Open the URL directly in your browser.';
    case 'RATE_LIMITED':
      return 'Platform rate limit reached. Wait a moment before retrying.';
    case 'BUSY':
      return 'Shared browser channel is busy. Retry shortly.';
    case 'TIMEOUT':
      return 'Request timed out. Increase timeout in settings or narrow your query.';
    case 'ABORTED':
      return 'Request cancelled.';
    case 'INVALID_COMMAND':
      return 'Only read-only search/read commands are permitted.';
    default:
      return hint || 'Check "agent-reach doctor" in your terminal.';
  }
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line.trim());
        if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
      } catch {
        /* keep scanning */
      }
    }
    return null;
  }
}

export class AgentReachAdapter {
  private execFileFn: ExecFileRunner;
  private resolveExeFn: (customPath?: string) => string | null;
  private getTimeoutMs: () => number;
  private getCustomPath: () => string;
  private cachedChannels: { at: number; data: AgentReachChannelsPayload } | null = null;

  constructor(opts?: {
    execFileFn?: ExecFileRunner;
    resolveExeFn?: (customPath?: string) => string | null;
    getTimeoutMs?: () => number;
    getCustomPath?: () => string;
  }) {
    this.execFileFn = opts?.execFileFn ?? defaultExecFileRunner;
    this.resolveExeFn = opts?.resolveExeFn ?? defaultResolveExecutable;
    this.getTimeoutMs = opts?.getTimeoutMs ?? (() => 25_000);
    this.getCustomPath = opts?.getCustomPath ?? (() => '');
  }

  private resolveExe(): string | null {
    return this.resolveExeFn(this.getCustomPath());
  }

  buildValidatedArgs(req: AgentReachRequest): { args: string[]; channel: string; action: string } | { error: string } {
    const action = (req.action ?? '').trim().toLowerCase();
    const channelRaw = (req.channel ?? '').trim().toLowerCase();

    if (!action || hasUnsafeControlOrFlag(action) || BLOCKED_ACTIONS.has(action)) {
      return { error: `Disallowed Agent Reach action: ${action || '(empty)'}` };
    }

    if (action === 'read' && !channelRaw) {
      const targetUrl = (req.url ?? req.query ?? '').trim();
      if (!isValidHttpUrl(targetUrl)) {
        return { error: 'URL read requires a valid http(s) URL' };
      }
      return { args: ['read', targetUrl], channel: 'auto', action: 'read' };
    }

    if (!channelRaw || hasUnsafeControlOrFlag(channelRaw) || !ALLOWED_CHANNELS.has(channelRaw)) {
      return { error: `Unsupported or unsafe channel: ${channelRaw || '(empty)'}` };
    }

    if (!ALLOWED_READ_ACTIONS.has(action)) {
      return { error: `Disallowed read action: ${action}` };
    }

    const args: string[] = [channelRaw, action];
    const limit =
      typeof req.limit === 'number' && Number.isFinite(req.limit)
        ? Math.max(1, Math.min(20, Math.round(req.limit)))
        : 5;

    if (action === 'hot' || action === 'hot_posts' || action === 'hot_stocks') {
      args.push('--limit', String(limit));
      return { args, channel: channelRaw, action };
    }

    const target = action === 'read' || action === 'subtitle' || action === 'thread'
      ? (req.url ?? req.query ?? '').trim()
      : (req.query ?? req.url ?? '').trim();

    if (!target || hasUnsafeControlOrFlag(target, true)) {
      return { error: 'Missing or invalid target argument' };
    }

    if (action === 'read' && channelRaw === 'web' && !isValidHttpUrl(target)) {
      return { error: 'Web read requires a valid http(s) URL' };
    }

    args.push(target);
    if (action === 'search' || action === 'node' || action === 'tweets' || action === 'posts' || action === 'jobs' || action === 'subreddit') {
      args.push('--limit', String(limit));
    }

    return { args, channel: channelRaw, action };
  }

  private async runCli(args: string[], signal?: AbortSignal): Promise<Record<string, unknown>> {
    const exe = this.resolveExe();
    if (!exe) {
      const err = new Error('agent-reach binary not found') as Error & { code?: string };
      err.code = 'NOT_INSTALLED';
      throw err;
    }
    const timeout = Math.max(3000, Math.min(60_000, this.getTimeoutMs()));
    try {
      const { stdout } = await this.execFileFn(exe, args, {
        timeout,
        signal,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      const parsed = parseJsonSafe(stdout);
      if (!parsed) throw new Error('Invalid JSON output from agent-reach');
      return parsed;
    } catch (err) {
      const e = err as Error & { code?: string; killed?: boolean; stdout?: string };
      if (signal?.aborted || e?.name === 'AbortError') {
        const abortedErr = new Error('Agent Reach request aborted') as Error & { code?: string };
        abortedErr.code = 'ABORTED';
        throw abortedErr;
      }
      if (e?.stdout) {
        const parsed = parseJsonSafe(e.stdout);
        if (parsed) return parsed;
      }
      if (e?.killed || e?.code === 'ETIMEDOUT') {
        const timeoutErr = new Error(`agent-reach timed out after ${timeout}ms`) as Error & { code?: string };
        timeoutErr.code = 'TIMEOUT';
        throw timeoutErr;
      }
      throw err;
    }
  }

  async listChannels(forceRefresh = false): Promise<AgentReachChannelsPayload> {
    if (!forceRefresh && this.cachedChannels && Date.now() - this.cachedChannels.at < 60_000) {
      return this.cachedChannels.data;
    }

    const exe = this.resolveExe();
    if (!exe) {
      return {
        installed: false,
        executablePath: null,
        channels: [],
        error: 'agent-reach not found on PATH or ~/.local/bin',
      };
    }

    try {
      const [channelsJson, doctorJson] = await Promise.all([
        this.runCli(['channels']),
        this.runCli(['doctor']).catch(() => null),
      ]);

      const rawChannels = Array.isArray(channelsJson.channels)
        ? (channelsJson.channels as Array<Record<string, unknown>>)
        : [];
      const doctorResult =
        doctorJson && typeof doctorJson.result === 'object' && doctorJson.result
          ? (doctorJson.result as Record<string, unknown>)
          : null;
      const doctorChannels = new Map<string, Record<string, unknown>>();
      if (doctorResult && Array.isArray(doctorResult.channels)) {
        for (const entry of doctorResult.channels as Array<Record<string, unknown>>) {
          if (typeof entry?.channel === 'string') {
            doctorChannels.set(entry.channel, entry);
          }
        }
      }

      const channels: AgentReachChannelInfo[] = rawChannels
        .filter((c) => typeof c?.name === 'string')
        .map((c) => {
          const name = String(c.name);
          const doc = doctorChannels.get(name);
          const status = typeof doc?.status === 'string' ? doc.status : c.level === 'default' ? 'ready' : 'unknown';
          const level = typeof c.level === 'string' ? c.level : 'optional';
          const available = status !== 'not_added';
          const actions = Array.isArray(c.actions)
            ? (c.actions as Array<Record<string, unknown>>)
                .map((a) => (typeof a?.name === 'string' ? a.name : ''))
                .filter(Boolean)
            : [];
          return {
            name,
            description: typeof c.description === 'string' ? c.description : name,
            level,
            status,
            available,
            actions,
            requiresLogin: Boolean(c.login),
            ...(typeof doc?.hint === 'string' ? { hint: doc.hint } : {}),
          };
        });

      const payload: AgentReachChannelsPayload = {
        installed: true,
        version: typeof doctorResult?.version === 'string' ? doctorResult.version : undefined,
        executablePath: exe,
        channels,
      };
      this.cachedChannels = { at: Date.now(), data: payload };
      return payload;
    } catch (err) {
      return {
        installed: false,
        executablePath: exe,
        channels: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async execute(req: AgentReachRequest, signal?: AbortSignal): Promise<AgentReachResponse> {
    const validated = this.buildValidatedArgs(req);
    if ('error' in validated) {
      return {
        ok: false,
        channel: req.channel ?? 'auto',
        action: req.action ?? '',
        items: [],
        errorCode: 'INVALID_COMMAND',
        error: validated.error,
        guidance: guidanceForError('INVALID_COMMAND', req.channel ?? 'auto'),
      };
    }

    try {
      const json = await this.runCli(validated.args, signal);
      if (json.ok === false) {
        const errObj = (json.error && typeof json.error === 'object' ? json.error : {}) as Record<string, unknown>;
        const rawCode = typeof errObj.code === 'string' ? errObj.code : 'EXEC_FAILED';
        const message = typeof errObj.message === 'string' ? errObj.message : 'Agent Reach command failed';
        const hint = typeof errObj.hint === 'string' ? errObj.hint : undefined;
        const code = mapErrorCode(rawCode, message);
        return {
          ok: false,
          channel: validated.channel,
          action: validated.action,
          items: [],
          errorCode: code,
          error: message,
          guidance: guidanceForError(code, validated.channel, hint),
        };
      }

      const rawItems = Array.isArray(json.items) ? (json.items as Array<Record<string, unknown>>) : [];
      const items: SearchResultItem[] = [];
      for (const it of rawItems) {
        if (!it || typeof it !== 'object') continue;
        const url =
          typeof it.url === 'string' && it.url.trim()
            ? it.url.trim()
            : typeof it.link === 'string' && it.link.trim()
              ? it.link.trim()
              : typeof req.url === 'string'
                ? req.url.trim()
                : '';
        const title =
          typeof it.title === 'string' && it.title.trim()
            ? it.title.trim()
            : url || `${validated.channel} item`;
        const snippetRaw =
          typeof it.text === 'string'
            ? it.text
            : typeof it.snippet === 'string'
              ? it.snippet
              : typeof it.content === 'string'
                ? it.content
                : typeof it.summary === 'string'
                  ? it.summary
                  : '';
        if (!url && !snippetRaw) continue;
        items.push({
          title,
          url: url || `https://agent-reach.local/${encodeURIComponent(validated.channel)}`,
          snippet: snippetRaw.replace(/\s+/g, ' ').trim().slice(0, 600),
          engine: 'agent-reach',
          source: `Agent Reach · ${validated.channel}`,
          ...(typeof it.published_at === 'string' && it.published_at.trim()
            ? { publishedAt: it.published_at.trim().slice(0, 32) }
            : {}),
          ...(typeof it.author === 'string' && it.author.trim() ? { authors: it.author.trim() } : {}),
          sourceTier: 'L3',
          authorship: 'external_reference',
          profileEligible: false,
        });
      }

      return {
        ok: true,
        channel: validated.channel,
        action: validated.action,
        items,
      };
    } catch (err) {
      const codeRaw = (err as { code?: string })?.code;
      const code: AgentReachErrorCode =
        codeRaw === 'NOT_INSTALLED'
          ? 'NOT_INSTALLED'
          : codeRaw === 'ABORTED'
            ? 'ABORTED'
            : codeRaw === 'TIMEOUT'
              ? 'TIMEOUT'
              : 'EXEC_FAILED';
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        channel: validated.channel,
        action: validated.action,
        items: [],
        errorCode: code,
        error: msg,
        guidance: guidanceForError(code, validated.channel),
      };
    }
  }
}
