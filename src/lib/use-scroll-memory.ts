import { useLayoutEffect, useRef, type RefObject } from 'react';
import { getScrollOffset, setScrollOffset } from './scroll-memory';

export interface UseScrollMemoryOptions {
  active?: boolean;
  pauseSave?: boolean;
  restoreTrigger?: unknown;
}

interface PendingRestore {
  key: string;
  target: number;
  lastApplied: number;
  userCancelled: boolean;
}

const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
const SETTLE_TIMEOUT_MS = 1500;

export function useScrollMemory(
  ref: RefObject<HTMLElement | null>,
  key: string | null,
  options?: UseScrollMemoryOptions,
): void {
  const active = options?.active ?? true;
  const pauseSave = options?.pauseSave ?? false;
  const restoreTrigger = options?.restoreTrigger;

  const activeKeyRef = useRef<string | null>(null);
  const pendingRestoreRef = useRef<PendingRestore | null>(null);

  useLayoutEffect(() => {
    const rawEl = ref.current;
    if (!active || !key || pauseSave || !rawEl) {
      activeKeyRef.current = null;
      pendingRestoreRef.current = null;
      return;
    }
    const el: HTMLElement = rawEl;

    activeKeyRef.current = key;
    const saved = getScrollOffset(key);

    if (saved <= 0) {
      pendingRestoreRef.current = null;
      if (el.scrollTop !== 0) el.scrollTop = 0;
    } else {
      const max = Math.max(0, el.scrollHeight - el.clientHeight);
      const applied = Math.min(saved, max);
      pendingRestoreRef.current = {
        key,
        target: saved,
        lastApplied: applied,
        userCancelled: false,
      };
      if (Math.abs(el.scrollTop - applied) > 0.5) {
        el.scrollTop = applied;
      }
    }

    let disposed = false;
    let raf1 = 0;
    let raf2 = 0;
    let clearEchoRaf1 = 0;
    let clearEchoRaf2 = 0;
    let settleTimer: number | null = null;
    let ro: ResizeObserver | null = null;
    let mo: MutationObserver | null = null;
    const observedChildren = new Set<Element>();

    const onUserInput = () => {
      const pending = pendingRestoreRef.current;
      if (pending && pending.key === key) {
        pending.userCancelled = true;
        pendingRestoreRef.current = null;
      }
      stopSettle();
    };

    const onUserKeyDown = (e: KeyboardEvent) => {
      if (SCROLL_KEYS.has(e.key)) onUserInput();
    };

    const onAsyncSettle = () => {
      if (disposed) return;
      const pending = pendingRestoreRef.current;
      if (!pending || pending.userCancelled || pending.key !== activeKeyRef.current || !el.isConnected) {
        stopSettle();
        return;
      }
      const max = Math.max(0, el.scrollHeight - el.clientHeight);
      const nextApplied = Math.min(pending.target, max);
      if (Math.abs(el.scrollTop - nextApplied) > 0.5) {
        pending.lastApplied = nextApplied;
        el.scrollTop = nextApplied;
      }
      if (max >= pending.target - 1) {
        stopSettle();
        scheduleEchoClear();
      }
    };

    function stopSettle() {
      if (raf1) { cancelAnimationFrame(raf1); raf1 = 0; }
      if (raf2) { cancelAnimationFrame(raf2); raf2 = 0; }
      if (settleTimer !== null) { window.clearTimeout(settleTimer); settleTimer = null; }
      if (ro) { ro.disconnect(); ro = null; }
      if (mo) { mo.disconnect(); mo = null; }
      observedChildren.clear();
      el.removeEventListener('load', onAsyncSettle, true);
      el.removeEventListener('wheel', onUserInput);
      el.removeEventListener('pointerdown', onUserInput);
      el.removeEventListener('touchstart', onUserInput);
      el.removeEventListener('keydown', onUserKeyDown);
    }

    function scheduleEchoClear() {
      if (clearEchoRaf1) cancelAnimationFrame(clearEchoRaf1);
      if (clearEchoRaf2) cancelAnimationFrame(clearEchoRaf2);
      clearEchoRaf1 = requestAnimationFrame(() => {
        clearEchoRaf1 = 0;
        if (disposed) return;
        clearEchoRaf2 = requestAnimationFrame(() => {
          clearEchoRaf2 = 0;
          if (disposed) return;
          const pending = pendingRestoreRef.current;
          if (pending && pending.key === key) {
            pendingRestoreRef.current = null;
          }
        });
      });
    }

    const observeChildren = () => {
      if (!ro) return;
      for (const child of Array.from(el.children)) {
        if (!observedChildren.has(child)) {
          observedChildren.add(child);
          ro.observe(child);
        }
      }
    };

    const pending = pendingRestoreRef.current;
    if (pending) {
      const initialMax = Math.max(0, el.scrollHeight - el.clientHeight);
      if (initialMax >= pending.target - 1) {
        scheduleEchoClear();
      } else {
        if (typeof ResizeObserver !== 'undefined') {
          ro = new ResizeObserver(onAsyncSettle);
          ro.observe(el);
          observeChildren();
        }
        if (typeof MutationObserver !== 'undefined') {
          mo = new MutationObserver(() => {
            observeChildren();
            onAsyncSettle();
          });
          mo.observe(el, { childList: true, subtree: true });
        }
        el.addEventListener('load', onAsyncSettle, true);
        el.addEventListener('wheel', onUserInput, { passive: true });
        el.addEventListener('pointerdown', onUserInput, { passive: true });
        el.addEventListener('touchstart', onUserInput, { passive: true });
        el.addEventListener('keydown', onUserKeyDown, { passive: true });

        raf1 = requestAnimationFrame(() => {
          raf1 = 0;
          onAsyncSettle();
          if (!disposed && pendingRestoreRef.current && !pendingRestoreRef.current.userCancelled) {
            raf2 = requestAnimationFrame(() => {
              raf2 = 0;
              onAsyncSettle();
            });
          }
        });

        settleTimer = window.setTimeout(() => {
          settleTimer = null;
          stopSettle();
          const cur = pendingRestoreRef.current;
          if (cur && cur.key === key) {
            pendingRestoreRef.current = null;
          }
        }, SETTLE_TIMEOUT_MS);
      }
    }

    const onScroll = () => {
      if (disposed || key !== activeKeyRef.current || !el.isConnected) return;
      const top = el.scrollTop;
      const curPending = pendingRestoreRef.current;
      if (curPending && curPending.key === key) {
        const max = Math.max(0, el.scrollHeight - el.clientHeight);
        const isEcho = Math.abs(top - curPending.lastApplied) <= 2;
        const isTemporaryClamp = max < curPending.target && Math.abs(top - max) <= 2;
        if (isEcho || isTemporaryClamp) return;
        curPending.userCancelled = true;
        pendingRestoreRef.current = null;
        stopSettle();
      }
      setScrollOffset(key, top);
    };

    el.addEventListener('scroll', onScroll, { passive: true });

    return () => {
      disposed = true;
      if (clearEchoRaf1) cancelAnimationFrame(clearEchoRaf1);
      if (clearEchoRaf2) cancelAnimationFrame(clearEchoRaf2);
      el.removeEventListener('scroll', onScroll);
      stopSettle();
      if (activeKeyRef.current === key) activeKeyRef.current = null;
      if (pendingRestoreRef.current?.key === key) pendingRestoreRef.current = null;
    };
  }, [ref, key, active, pauseSave, restoreTrigger]);
}
