"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type PointerFxOptions = {
  /** 聚光灯：写入 --mx/--my（百分比）。默认开启 */
  spotlight?: boolean;
  /** 3D 倾斜：写入 --tilt-x/--tilt-y（归一化 -1~1）。默认关闭 */
  tilt?: boolean;
  /** 磁吸位移：写入 --mag-x/--mag-y（px）。默认关闭 */
  magnetic?: boolean;
  /** 磁吸强度，配合 magnetic */
  strength?: number;
  /** 点击时产生递增的 ripple key，配合 .zd-fx-ripple */
  ripple?: boolean;
};

/**
 * 通用指针特效 hook：只在 DOM 上写 CSS 变量，涟漪以外不触发 React 渲染。
 * 尊重 prefers-reduced-motion：开启时不再写入位移/倾斜变量（CSS 亦已降级）。
 *
 * 用法：
 *   const { bind, rippleKey } = usePointerFx<HTMLButtonElement>({ magnetic: true, ripple: true });
 *   <button {...bind}>...{ripple ? <span key={rippleKey} className="zd-fx-ripple" /> : null}</button>
 */
export function usePointerFx<T extends HTMLElement = HTMLElement>(
  options: PointerFxOptions = {}
) {
  const {
    spotlight = true,
    tilt = false,
    magnetic = false,
    strength = 0.18,
    ripple = false,
  } = options;

  const ref = useRef<T | null>(null);
  const reducedRef = useRef(false);
  const [rippleKey, setRippleKey] = useState(0);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => {
      reducedRef.current = mq.matches;
    };
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const onPointerMove = useCallback(
    (event: React.PointerEvent<T>) => {
      const el = ref.current;
      if (!el || reducedRef.current) return;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const px = (event.clientX - rect.left) / rect.width;
      const py = (event.clientY - rect.top) / rect.height;

      if (spotlight) {
        el.style.setProperty("--mx", `${(px * 100).toFixed(2)}%`);
        el.style.setProperty("--my", `${(py * 100).toFixed(2)}%`);
      }
      if (tilt) {
        el.style.setProperty("--tilt-x", (0.5 - py).toFixed(3));
        el.style.setProperty("--tilt-y", (px - 0.5).toFixed(3));
      }
      if (magnetic) {
        const dx = Math.max(-120, Math.min(120, event.clientX - (rect.left + rect.width / 2)));
        const dy = Math.max(-120, Math.min(120, event.clientY - (rect.top + rect.height / 2)));
        el.style.setProperty("--mag-x", (dx * strength).toFixed(2));
        el.style.setProperty("--mag-y", (dy * strength).toFixed(2));
      }
    },
    [spotlight, tilt, magnetic, strength]
  );

  const onPointerLeave = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    if (tilt) {
      el.style.setProperty("--tilt-x", "0");
      el.style.setProperty("--tilt-y", "0");
    }
    if (magnetic) {
      el.style.setProperty("--mag-x", "0");
      el.style.setProperty("--mag-y", "0");
    }
  }, [tilt, magnetic]);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<T>) => {
      const el = ref.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width && rect.height) {
        const px = ((event.clientX - rect.left) / rect.width) * 100;
        const py = ((event.clientY - rect.top) / rect.height) * 100;
        el.style.setProperty("--mx", `${px.toFixed(2)}%`);
        el.style.setProperty("--my", `${py.toFixed(2)}%`);
      }
      setRippleKey((k) => k + 1);
    },
    []
  );

  const bind = {
    ref,
    onPointerMove,
    onPointerLeave,
    ...(ripple ? { onPointerDown } : {}),
  };

  return { ref, bind, rippleKey };
}
