import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { isMobile } from "../../shared/api/api";
import { triggerHaptic } from "../../shared/lib/haptics";

export const PULL_REFRESHING_HEIGHT = 40;
const PULL_TRIGGER_HEIGHT = 50;
const PULL_MAX_HEIGHT = 88;
const PULL_DAMPING_DISTANCE = 100;
const PULL_SETTLE_MS = 220;

export type PullStage = "idle" | "pulling" | "ready";

/** Full-page mobile pull-to-refresh gesture with damped translate3d spring-back and click suppression. */
export function usePullToRefresh({
  scrollRef,
  active,
  disabled,
  refreshing,
  onRefresh,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  active: boolean;
  disabled: boolean;
  refreshing: boolean;
  onRefresh: () => void | Promise<void>;
}) {
  const pullContentRef = useRef<HTMLDivElement>(null);
  const pullIndicatorRef = useRef<HTMLDivElement>(null);
  const pullSettleTimerRef = useRef(0);
  const pullDistanceRef = useRef(0);
  const refreshingRef = useRef(refreshing);
  refreshingRef.current = refreshing;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const [pullStage, setPullStage] = useState<PullStage>("idle");

  const applyPullVisual = useCallback((height: number, animate: boolean) => {
    window.clearTimeout(pullSettleTimerRef.current);
    pullSettleTimerRef.current = 0;
    const clamped = Math.max(0, Math.round(height));
    const prev = pullDistanceRef.current;
    pullDistanceRef.current = clamped;
    const indicator = pullIndicatorRef.current;
    const content = pullContentRef.current;
    const reducedMotion = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const shouldAnimate = animate && !reducedMotion && (prev > 0 || clamped > 0);
    if (indicator) {
      indicator.style.transition = shouldAnimate
        ? `transform ${PULL_SETTLE_MS}ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease`
        : "none";
      if (clamped > 0) {
        const indicatorY = Math.round(clamped / 2 + PULL_REFRESHING_HEIGHT / 2);
        indicator.style.transform = `translate3d(0, ${indicatorY}px, 0)`;
        indicator.style.opacity = String(Math.min(1, clamped / 28));
      } else if (shouldAnimate) {
        indicator.style.transform = "translate3d(0, 0, 0)";
        indicator.style.opacity = "0";
      } else {
        indicator.style.transform = "";
        indicator.style.opacity = "";
        indicator.style.transition = "";
      }
    }
    if (content) {
      content.style.transition = shouldAnimate
        ? `transform ${PULL_SETTLE_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`
        : "none";
      if (clamped > 0) {
        content.style.transform = `translate3d(0, ${clamped}px, 0)`;
      } else if (shouldAnimate) {
        content.style.transform = "translate3d(0, 0, 0)";
        pullSettleTimerRef.current = window.setTimeout(() => {
          pullSettleTimerRef.current = 0;
          if (pullDistanceRef.current !== 0) return;
          const target = pullContentRef.current;
          if (target) {
            target.style.transform = "";
            target.style.transition = "";
          }
          if (pullIndicatorRef.current) {
            pullIndicatorRef.current.style.transform = "";
            pullIndicatorRef.current.style.opacity = "";
            pullIndicatorRef.current.style.transition = "";
          }
        }, PULL_SETTLE_MS + 20);
      } else {
        content.style.transform = "";
        content.style.transition = "";
      }
    }
  }, []);

  useEffect(() => () => window.clearTimeout(pullSettleTimerRef.current), []);

  useEffect(() => {
    if (!isMobile) return;
    if (refreshing && active && !disabled) {
      applyPullVisual(PULL_REFRESHING_HEIGHT, true);
    } else if (!refreshing && pullDistanceRef.current > 0) {
      applyPullVisual(0, true);
    }
  }, [refreshing, active, disabled, applyPullVisual]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!isMobile || !scroller || !active || disabled) {
      applyPullVisual(0, false);
      setPullStage("idle");
      return;
    }
    let tracking = false;
    let activePointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let currentPull = 0;
    let armedHaptic = false;
    let suppressClick = false;
    let suppressTimer = 0;
    let stage: PullStage = "idle";
    let pointerWindowBound = false;
    let touchMoveBound = false;
    let pullRafId = 0;
    let pendingPull = 0;

    const cancelPullFrame = () => {
      if (pullRafId) {
        window.cancelAnimationFrame(pullRafId);
        pullRafId = 0;
      }
    };

    const schedulePullVisual = (height: number) => {
      pendingPull = height;
      if (pullRafId) return;
      pullRafId = window.requestAnimationFrame(() => {
        pullRafId = 0;
        applyPullVisual(pendingPull, false);
      });
    };

    const inRefreshRegion = (target: EventTarget | null) =>
      target instanceof Element
      && scroller.contains(target)
      && !target.closest("input, textarea, select, [role=menu], [role=dialog]");

    const setStage = (next: PullStage) => {
      if (stage === next) return;
      stage = next;
      setPullStage(next);
    };

    const unbindWindowPointer = () => {
      if (!pointerWindowBound) return;
      pointerWindowBound = false;
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
    };

    const unbindTouchMove = () => {
      if (!touchMoveBound) return;
      touchMoveBound = false;
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("touchend", onTouchEnd);
      scroller.removeEventListener("touchcancel", onTouchCancel);
    };

    const resetGesture = (animate = false) => {
      tracking = false;
      activePointerId = null;
      currentPull = 0;
      armedHaptic = false;
      cancelPullFrame();
      unbindWindowPointer();
      unbindTouchMove();
      applyPullVisual(0, animate);
      setStage("idle");
    };

    const updatePull = (dx: number, dy: number, threshold: number, event: Event) => {
      if (currentPull === 0) {
        if (dy <= 0 || Math.abs(dx) > Math.abs(dy)) {
          tracking = false;
          activePointerId = null;
          unbindWindowPointer();
          unbindTouchMove();
          return;
        }
      } else if (dy <= 0) {
        currentPull = 0;
        armedHaptic = false;
        cancelPullFrame();
        applyPullVisual(0, false);
        setStage("idle");
        return;
      }
      if (scroller.scrollTop > 1) {
        resetGesture(false);
        return;
      }
      if (dy > threshold && (currentPull > 0 || Math.abs(dy) >= Math.abs(dx) * 1.15)) {
        if (event.cancelable) event.preventDefault();
        currentPull = Math.min(
          PULL_MAX_HEIGHT,
          PULL_MAX_HEIGHT * (1 - Math.exp(-(dy - threshold) / PULL_DAMPING_DISTANCE)),
        );
        schedulePullVisual(currentPull);
        setStage(currentPull >= PULL_TRIGGER_HEIGHT ? "ready" : "pulling");
        if (currentPull >= PULL_TRIGGER_HEIGHT && !armedHaptic) {
          armedHaptic = true;
          triggerHaptic("tap");
        } else if (currentPull < PULL_TRIGGER_HEIGHT) {
          armedHaptic = false;
        }
      }
    };

    const finishGesture = (cancelled: boolean) => {
      if (!tracking) return;
      const engaged = currentPull > 0;
      const shouldRefresh = !cancelled && currentPull >= PULL_TRIGGER_HEIGHT && !refreshingRef.current;
      tracking = false;
      activePointerId = null;
      currentPull = 0;
      armedHaptic = false;
      cancelPullFrame();
      unbindWindowPointer();
      unbindTouchMove();
      setStage("idle");
      if (engaged) {
        suppressClick = true;
        window.clearTimeout(suppressTimer);
        suppressTimer = window.setTimeout(() => { suppressClick = false; }, 160);
      }
      if (shouldRefresh) {
        applyPullVisual(PULL_REFRESHING_HEIGHT, true);
        void onRefreshRef.current();
      } else {
        applyPullVisual(0, engaged);
      }
    };

    const clearClickSuppression = () => {
      window.clearTimeout(suppressTimer);
      suppressTimer = 0;
      suppressClick = false;
    };

    const onTouchStart = (event: TouchEvent) => {
      clearClickSuppression();
      if (refreshingRef.current || event.touches.length !== 1 || scroller.scrollTop > 1 || !inRefreshRegion(event.target)) {
        if (currentPull > 0) resetGesture(true);
        else {
          tracking = false;
          unbindTouchMove();
        }
        return;
      }
      const touch = event.touches[0];
      tracking = true;
      activePointerId = null;
      startX = touch.clientX;
      startY = touch.clientY;
      currentPull = 0;
      armedHaptic = false;
      if (!touchMoveBound) {
        touchMoveBound = true;
        scroller.addEventListener("touchmove", onTouchMove, { passive: false });
        scroller.addEventListener("touchend", onTouchEnd, { passive: true });
        scroller.addEventListener("touchcancel", onTouchCancel, { passive: true });
      }
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!tracking || activePointerId !== null) return;
      if (event.touches.length !== 1) {
        finishGesture(true);
        return;
      }
      const touch = event.touches[0];
      updatePull(touch.clientX - startX, touch.clientY - startY, 8, event);
    };

    const onTouchEnd = () => {
      if (activePointerId !== null) return;
      finishGesture(false);
    };

    const onTouchCancel = () => {
      if (activePointerId !== null) return;
      finishGesture(true);
    };

    const onPointerDown = (event: PointerEvent) => {
      clearClickSuppression();
      if (event.pointerType === "touch" || !event.isPrimary || event.button !== 0) return;
      if (refreshingRef.current || scroller.scrollTop > 1 || !inRefreshRegion(event.target)) return;
      tracking = true;
      activePointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      currentPull = 0;
      armedHaptic = false;
      if (!pointerWindowBound) {
        pointerWindowBound = true;
        window.addEventListener("pointermove", onPointerMove, { passive: false });
        window.addEventListener("pointerup", onPointerUp);
        window.addEventListener("pointercancel", onPointerCancel);
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!tracking || activePointerId !== event.pointerId) return;
      updatePull(event.clientX - startX, event.clientY - startY, 12, event);
    };

    const onPointerUp = (event: PointerEvent) => {
      if (activePointerId !== event.pointerId) return;
      finishGesture(false);
    };

    const onPointerCancel = (event: PointerEvent) => {
      if (activePointerId !== event.pointerId) return;
      finishGesture(true);
    };

    const onClickCapture = (event: MouseEvent) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    };

    const onInterrupt = () => {
      if (tracking || currentPull > 0 || stage !== "idle") resetGesture(false);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") onInterrupt();
    };

    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("pointerdown", onPointerDown);
    scroller.addEventListener("click", onClickCapture, true);
    window.addEventListener("blur", onInterrupt);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelPullFrame();
      window.clearTimeout(suppressTimer);
      unbindWindowPointer();
      unbindTouchMove();
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("pointerdown", onPointerDown);
      scroller.removeEventListener("click", onClickCapture, true);
      window.removeEventListener("blur", onInterrupt);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [scrollRef, active, disabled, applyPullVisual]);

  return { pullContentRef, pullIndicatorRef, pullStage };
}
