"use client";

import { useEffect } from "react";

/**
 * WalletConnect's QR modal renders <div id="wcm-modal" role="alertdialog"> inside the
 * shadow root of <wcm-modal>, without an accessible name (axe: aria-dialog-name, serious).
 * This gives that dialog (and any other unnamed dialog/alertdialog) an aria-label.
 */
function labelDialogs(root: Document | ShadowRoot) {
  root.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]').forEach((el) => {
    const labelledBy = el.getAttribute("aria-labelledby");
    const hasLabelledBy =
      !!labelledBy &&
      labelledBy
        .split(/\s+/)
        .some((id) => (root instanceof ShadowRoot ? root : document).getElementById?.(id)?.textContent?.trim() || document.getElementById(id)?.textContent?.trim());
    if (el.getAttribute("aria-label")?.trim() || hasLabelledBy || el.getAttribute("title")?.trim()) return;
    el.setAttribute("aria-label", el.id === "wcm-modal" ? "WalletConnect" : "Dialog");
  });
  root.querySelectorAll<HTMLElement>("*").forEach((el) => {
    if (el.shadowRoot) {
      watch(el.shadowRoot);
      labelDialogs(el.shadowRoot);
    }
  });
}

const watched = new WeakSet<Node>();
let observer: MutationObserver | null = null;

function watch(root: Node) {
  if (!observer || watched.has(root)) return;
  watched.add(root);
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["role", "class", "aria-label", "aria-labelledby"] });
}

export function DialogNameFix() {
  useEffect(() => {
    let scheduled = false;
    const run = () => {
      scheduled = false;
      labelDialogs(document);
    };
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(run);
    };
    observer = new MutationObserver(schedule);
    watch(document.documentElement);
    run();
    // WalletConnect creates its modal lazily; a light poll catches shadow roots attached later.
    const timer = window.setInterval(schedule, 1500);
    return () => {
      observer?.disconnect();
      observer = null;
      window.clearInterval(timer);
    };
  }, []);
  return null;
}
