"use client";

import { useEffect, useState } from "react";

/** Tiny module-level toast bus — mirrors the prototype's single toast. */
let emit: ((msg: string, ms?: number) => void) | null = null;

/** `ms` lets a completion notice linger (default 1.8 s for the usual quick confirmations). */
export function toast(msg: string, ms?: number) {
  emit?.(msg, ms);
}

export function Toaster() {
  const [msg, setMsg] = useState("");
  const [show, setShow] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    emit = (m, ms) => {
      setMsg(m);
      setShow(true);
      clearTimeout(timer);
      timer = setTimeout(() => setShow(false), ms ?? 1800);
    };
    return () => {
      emit = null;
      clearTimeout(timer);
    };
  }, []);

  return (
    <div
      aria-live="polite"
      className={`absolute bottom-[29px] left-1/2 z-[160] rounded-[13px] bg-[rgba(14,16,20,.92)] px-[14px] py-[11px] text-[11.5px] font-[590] text-white shadow-[0_12px_30px_rgba(14,16,20,.23)] transition-all duration-[240ms] ease-spring ${
        show
          ? "-translate-x-1/2 translate-y-0 opacity-100"
          : "pointer-events-none -translate-x-1/2 translate-y-3 opacity-0"
      }`}
    >
      {msg}
    </div>
  );
}
