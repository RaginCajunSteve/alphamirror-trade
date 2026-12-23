"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";

const SupportChatPanel = dynamic(
  () => import("./SupportChatPanel").then((m) => m.SupportChatPanel),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-[min(28rem,70vh)] items-center justify-center p-6 text-sm text-muted">
        Loading support chat…
      </div>
    ),
  },
);

type Props = {
  variant?: "floating" | "embedded";
};

export function SupportChatWidget({ variant = "floating" }: Props) {
  const [open, setOpen] = useState(false);

  // On phones the floating buttons are hidden (they covered page content); the header's
  // mobile menu opens Help / Feedback through this event instead.
  useEffect(() => {
    if (variant !== "floating") return;
    const onOpen = (e: Event) => {
      if ((e as CustomEvent<string>).detail === "help") setOpen(true);
    };
    window.addEventListener("alphamirror:open-widget", onOpen);
    return () => window.removeEventListener("alphamirror:open-widget", onOpen);
  }, [variant]);

  if (variant === "embedded") {
    return (
      <div className="rounded-2xl border border-border bg-background overflow-hidden shadow-lg">
        <SupportChatPanel onClose={() => {}} />
      </div>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Help"
        className="fixed bottom-5 left-5 z-50 hidden rounded-full md:block border border-border bg-surface px-4 py-2.5 text-sm font-medium shadow-lg hover:border-accent/50 transition-colors"
      >
        Help
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-4 sm:items-center">
          <div className="w-full max-w-md rounded-2xl border border-border bg-background shadow-2xl overflow-hidden">
            <SupportChatPanel onClose={() => setOpen(false)} />
          </div>
        </div>
      )}
    </>
  );
}
